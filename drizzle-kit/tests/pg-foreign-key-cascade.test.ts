import { pgSchema, pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { randomUUID } from 'node:crypto';
import { Client, escapeIdentifier } from 'pg';
import { expect, it } from 'vitest';
import { generateDrizzleJson, generateMigration } from '../src/api';

// A migration drops tables (DROP TABLE ... CASCADE) before it drops the foreign keys of the tables it keeps. When a kept
// table's key points to a dropped table, the CASCADE has already removed it: the key drop must not fail.

function referencedTableSnapshots(schemaName?: string) {
	const schema = schemaName ? pgSchema(schemaName) : undefined;
	const users = schema
		? schema.table('users', { id: uuid('id').primaryKey() })
		: pgTable('users', { id: uuid('id').primaryKey() });
	const withReference = pgTable('orders', {
		id: uuid('id').primaryKey(),
		title: text('title'),
		userId: uuid('userId').references(() => users.id, { onDelete: 'set null' }),
	});
	const withoutReference = pgTable('orders', {
		id: uuid('id').primaryKey(),
		title: text('title'),
		userId: uuid('userId'),
	});
	const before = generateDrizzleJson({ ...(schema ? { schema } : {}), users, orders: withReference });
	const after = generateDrizzleJson({ orders: withoutReference });
	return { before, after };
}

it('drops a foreign key to a dropped table only if the CASCADE left it', async () => {
	const { before, after } = referencedTableSnapshots();
	const statements = await generateMigration(before, after);
	const tableDrop = statements.findIndex((statement) => statement.trim() === 'DROP TABLE "users" CASCADE;');
	const keyDrop = statements.findIndex((statement) =>
		statement.trim() === 'ALTER TABLE "orders" DROP CONSTRAINT IF EXISTS "orders_userId_users_id_fk";'
	);
	expect(tableDrop).toBeGreaterThanOrEqual(0);
	expect(keyDrop).toBeGreaterThan(tableDrop);
});

it('drops a foreign key of a kept table with IF EXISTS', async () => {
	const users = pgTable('users', { id: uuid('id').primaryKey() });
	const before = generateDrizzleJson({
		users,
		orders: pgTable('orders', { id: uuid('id').primaryKey(), userId: uuid('userId').references(() => users.id) }),
	});
	const after = generateDrizzleJson({
		users,
		orders: pgTable('orders', { id: uuid('id').primaryKey(), userId: uuid('userId') }),
	});
	const statements = await generateMigration(before, after);
	expect(statements.map((statement) => statement.trim())).toStrictEqual([
		'ALTER TABLE "orders" DROP CONSTRAINT IF EXISTS "orders_userId_users_id_fk";',
	]);
});

it.skipIf(!process.env.DRIZZLE_FUNCTION_TEST_DATABASE_URL)(
	'runs a migration that drops a referenced table, in public and in another schema',
	async () => {
		const client = new Client({ connectionString: process.env.DRIZZLE_FUNCTION_TEST_DATABASE_URL });
		await client.connect();
		const database = `fk_cascade_${randomUUID().replaceAll('-', '')}`;
		await client.query(`CREATE DATABASE ${escapeIdentifier(database)}`);
		try {
			for (const schemaName of [undefined, 'auth']) {
				const url = new URL(process.env.DRIZZLE_FUNCTION_TEST_DATABASE_URL!);
				url.pathname = `/${database}`;
				const target = new Client({ connectionString: url.toString() });
				await target.connect();
				try {
					const { before, after } = referencedTableSnapshots(schemaName);
					await target.query('BEGIN');
					for (const statement of await generateMigration(generateDrizzleJson({}), before)) {
						await target.query(statement);
					}
					for (const statement of await generateMigration(before, after)) {
						await target.query(statement);
					}
					const { rows } = await target.query(
						`SELECT to_regclass($1) AS users, (SELECT count(*)::int FROM pg_constraint WHERE contype = 'f') AS keys`,
						[schemaName ? `${schemaName}.users` : 'public.users'],
					);
					expect(rows[0]).toStrictEqual({ users: null, keys: 0 });
				} finally {
					await target.query('ROLLBACK');
					await target.end();
				}
			}
		} finally {
			await client.query(`DROP DATABASE IF EXISTS ${escapeIdentifier(database)}`);
			await client.end();
		}
	},
);
