import type {
	AgentSubmissionStore,
	PersistenceAdapter,
	PersistenceStores,
} from '../agent-execution-store.ts';
import { describeErrorChain, formatErrorForLog } from '../errors.ts';
import {
	ensureSqlConversationStreamTables,
	SqliteConversationStreamStore,
} from '../runtime/conversation-stream-store.ts';
import {
	createSqlAgentExecutionStoreFromSql,
	ensureSqlAgentExecutionTables,
} from '../sql-agent-execution-store.ts';
import { ensureSqlAttachmentTable, SqliteAttachmentStore } from '../sql-attachment-store.ts';
import type { SqlStorage } from '../sql-storage.ts';

interface CloudflareDurableObjectStorage {
	readonly sql?: SqlStorage;
	transactionSync?<T>(closure: () => T): T;
}

interface SqliteStoragePrimitives {
	readonly sql: SqlStorage;
	readonly runTransaction: <T>(closure: () => T) => T;
}

/**
 * Wrap a store-initialization failure so it survives the Durable Object
 * boundary. These wrappers run in the DO constructor: the throw tunnels
 * across `stub.fetch()` message-only, so the full cause chain is flattened
 * into the message, and the real error — stacks and all — is logged DO-side
 * first. That log line is the only place the original stack ever exists, and
 * the only coverage for alarm-driven wakes that have no HTTP caller at all.
 * The constructor-throw semantics stay: a DO that cannot open its storage
 * fails loudly and lets the platform re-instantiate on the next request.
 */
function initFailure(target: string, what: string, cause: unknown): Error {
	const wrapped = new Error(
		`[flue] ${target} could not initialize its ${what}. ` +
			`Underlying error: ${describeErrorChain(cause)}`,
		{ cause },
	);
	console.error(formatErrorForLog(wrapped));
	return wrapped;
}

function durableAgentClass(className: string): string {
	return `Cloudflare durable agent class "${className}"`;
}

function requireSqliteStorage(
	storage: CloudflareDurableObjectStorage | undefined,
	target: string,
	className?: string,
): SqliteStoragePrimitives {
	const sql = storage?.sql;
	const transactionSync = storage?.transactionSync;
	if (!sql || typeof sql.exec !== 'function' || typeof transactionSync !== 'function') {
		const migrationInstructions = className
			? `Add "${className}" to a Wrangler migration's "new_sqlite_classes" list before its first deploy; `
			: "Add the Durable Object class hosting this adapter to a Wrangler migration's " +
				'"new_sqlite_classes" list before its first deploy; ';
		throw new Error(
			`[flue] ${target} requires Durable Object SQLite. ` +
				migrationInstructions +
				'do not use legacy "new_classes". Existing KV-backed Durable Object classes cannot be converted ' +
				'to SQLite in place.',
		);
	}
	return {
		sql,
		runTransaction: <T>(closure: () => T): T => transactionSync.call(storage, closure) as T,
	};
}

function createConversationStores({ sql, runTransaction }: SqliteStoragePrimitives) {
	return {
		conversationStreamStore: new SqliteConversationStreamStore(sql, runTransaction),
		attachmentStore: new SqliteAttachmentStore(sql, runTransaction),
	};
}

function createPersistenceStores({
	sql,
	runTransaction,
}: SqliteStoragePrimitives): PersistenceStores {
	return {
		submissionStore: createSqlAgentExecutionStoreFromSql(sql, runTransaction),
		...createConversationStores({ sql, runTransaction }),
	};
}

/**
 * Creates a SQLite-backed {@link PersistenceAdapter} for application-owned
 * Cloudflare Durable Objects. Generated Cloudflare agents initialize
 * persistence automatically and do not use this adapter.
 *
 * The Durable Object class that hosts this adapter must be introduced through
 * a Wrangler `new_sqlite_classes` migration.
 *
 * @example
 * ```ts
 * import { durableObjectSqlite } from '@flue/runtime/cloudflare';
 *
 * const adapter = durableObjectSqlite(ctx.storage);
 * ```
 */
export function durableObjectSqlite(storage: DurableObjectStorage): PersistenceAdapter {
	const target = 'Cloudflare Durable Object persistence adapter';
	const primitives = requireSqliteStorage(storage, target);
	return {
		migrate() {
			try {
				ensureSqlAgentExecutionTables(primitives.sql);
				ensureSqlConversationStreamTables(primitives.sql);
				ensureSqlAttachmentTable(primitives.sql);
			} catch (cause) {
				throw initFailure(target, 'SQLite persistence', cause);
			}
		},
		connect() {
			try {
				return createPersistenceStores(primitives);
			} catch (cause) {
				throw initFailure(target, 'SQLite persistence stores', cause);
			}
		},
	};
}

/**
 * Internal generated-agent compatibility helper. Application-owned Durable
 * Objects should use {@link durableObjectSqlite} instead.
 */
export function createSqlConversationStores(
	storage: CloudflareDurableObjectStorage,
	className: string,
) {
	const sql = storage.sql as SqlStorage;
	const transactionSync = storage.transactionSync as NonNullable<
		CloudflareDurableObjectStorage['transactionSync']
	>;
	const runTransaction = <T>(closure: () => T): T => transactionSync.call(storage, closure) as T;
	try {
		ensureSqlAttachmentTable(sql);
		return createConversationStores({ sql, runTransaction });
	} catch (cause) {
		throw initFailure(durableAgentClass(className), 'SQLite conversation stores', cause);
	}
}

/** Internal generated-agent compatibility helper. */
export function createSqlAgentExecutionStore(
	storage: CloudflareDurableObjectStorage | undefined,
	className: string,
): AgentSubmissionStore {
	const target = durableAgentClass(className);
	const primitives = requireSqliteStorage(storage, target, className);
	try {
		ensureSqlAgentExecutionTables(primitives.sql);
		return createSqlAgentExecutionStoreFromSql(primitives.sql, primitives.runTransaction);
	} catch (cause) {
		throw initFailure(target, 'SQLite execution store', cause);
	}
}
