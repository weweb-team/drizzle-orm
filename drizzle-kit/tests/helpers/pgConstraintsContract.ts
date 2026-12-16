import { randomUUID } from 'node:crypto';
import { Client, escapeIdentifier } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// WW-7127: composite foreign keys, composite UNIQUE / PRIMARY KEY constraints, EXCLUDE and
// CHECK constraints must survive introspection -> migration -> execution unchanged.
export function runPgConstraintsContract(api: typeof import('../../src/api')) {
	const databaseUrl = process.env.DRIZZLE_FUNCTION_TEST_DATABASE_URL;
	if (process.env.DRIZZLE_FUNCTION_TEST_REQUIRED === '1' && !databaseUrl) {
		throw new Error('DRIZZLE_FUNCTION_TEST_DATABASE_URL is required for PostgreSQL constraint contracts');
	}

	describe.skipIf(!databaseUrl)('table constraint migrations (PostgreSQL)', () => {
		let admin: Client;
		let source: Client;
		let target: Client;
		const suffix = randomUUID().replaceAll('-', '');
		const names = [`constraints_source_${suffix}`, `constraints_target_${suffix}`];

		beforeAll(async () => {
			admin = new Client({ connectionString: databaseUrl });
			await admin.connect();
			for (const name of names) await admin.query(`CREATE DATABASE ${escapeIdentifier(name)}`);
			const url = new URL(databaseUrl!);
			url.pathname = `/${names[0]}`;
			source = new Client({ connectionString: url.href });
			url.pathname = `/${names[1]}`;
			target = new Client({ connectionString: url.href });
			await source.connect();
			await target.connect();
		});

		afterAll(async () => {
			await source?.end();
			await target?.end();
			if (!admin) return;
			for (const name of names) await admin.query(`DROP DATABASE IF EXISTS ${escapeIdentifier(name)} WITH (FORCE)`);
			await admin.end();
		});

		beforeEach(async () => {
			for (const client of [source, target]) {
				await client.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public; CREATE EXTENSION btree_gist');
			}
		});

		async function snapshot(client: Client) {
			const db = { query: async (sql: string, params?: any[]) => (await client.query(sql, params)).rows };
			return { id: api.originUUID, prevId: '', ...await api.introspectPostgres(db, () => true, ['public']) };
		}

		// Migrates target to source, then checks that target now introspects like source and
		// that a second migration is empty.
		async function migrateAndCompare() {
			const wanted = await snapshot(source);
			const statements = await api.generateMigration(await snapshot(target), wanted);
			for (const statement of statements) await target.query(statement);
			const actual = await snapshot(target);
			expect(actual.tables).toEqual(wanted.tables);
			expect(await api.generateMigration(actual, wanted)).toEqual([]);
			return { wanted, statements };
		}

		// Column order of the child differs from the order of the foreign key, and the
		// paired columns have different types: a mispaired key can't be created.
		const parent = 'CREATE TABLE parents (id integer NOT NULL, tenant_id uuid NOT NULL, UNIQUE (tenant_id, id))';
		const child = 'CREATE TABLE children (tenant_id uuid NOT NULL, label text, parent_id integer NOT NULL)';
		const childFk =
			'ALTER TABLE children ADD CONSTRAINT children_parent_fk FOREIGN KEY (parent_id, tenant_id) REFERENCES parents (id, tenant_id) ON DELETE CASCADE';

		it('keeps the column pairs of a composite foreign key on a created table', async () => {
			await source.query(`${parent}; ${child}; ${childFk}`);
			const { wanted } = await migrateAndCompare();
			const fk = wanted.tables['public.children'].foreignKeys.children_parent_fk;
			expect(fk.columnsFrom).toEqual(['parent_id', 'tenant_id']);
			expect(fk.columnsTo).toEqual(['id', 'tenant_id']);
		});

		it('keeps the column pairs of a composite foreign key added to an existing table', async () => {
			for (const client of [source, target]) await client.query(`${parent}; ${child}`);
			await source.query(childFk);
			const { statements } = await migrateAndCompare();
			expect(statements).toHaveLength(1);
			expect(statements[0]).toContain(
				'FOREIGN KEY ("parent_id","tenant_id") REFERENCES "public"."parents"("id","tenant_id")',
			);
		});

		it('keeps a column used twice in a composite foreign key', async () => {
			await source.query(`
				CREATE TABLE pairs (a integer NOT NULL, b integer NOT NULL, PRIMARY KEY (a, b));
				CREATE TABLE same_pairs (x integer NOT NULL, FOREIGN KEY (x, x) REFERENCES pairs (a, b));
			`);
			const { wanted } = await migrateAndCompare();
			const [fk] = Object.values(wanted.tables['public.same_pairs'].foreignKeys);
			expect(fk.columnsFrom).toEqual(['x', 'x']);
			expect(fk.columnsTo).toEqual(['a', 'b']);
		});

		it('keeps the column order and NULLS NOT DISTINCT of composite UNIQUE constraints', async () => {
			const table = 'CREATE TABLE slots (a integer, b integer, c integer)';
			for (const client of [source, target]) await client.query(table);
			await source.query(`
				ALTER TABLE slots ADD CONSTRAINT slots_cba_key UNIQUE NULLS NOT DISTINCT (c, b, a);
				ALTER TABLE slots ADD CONSTRAINT slots_ba_key UNIQUE (b, a);
			`);
			const { wanted } = await migrateAndCompare();
			expect(wanted.tables['public.slots'].uniqueConstraints).toEqual({
				slots_cba_key: { name: 'slots_cba_key', columns: ['c', 'b', 'a'], nullsNotDistinct: true },
				slots_ba_key: { name: 'slots_ba_key', columns: ['b', 'a'], nullsNotDistinct: false },
			});
		});

		it('keeps the column order of a composite primary key', async () => {
			await source.query('CREATE TABLE memberships (user_id integer, team_id integer, PRIMARY KEY (team_id, user_id))');
			const { wanted } = await migrateAndCompare();
			expect(Object.values(wanted.tables['public.memberships'].compositePrimaryKeys)[0].columns).toEqual([
				'team_id',
				'user_id',
			]);
		});

		const bookings = 'CREATE TABLE bookings (room_id integer NOT NULL, during tstzrange NOT NULL, cancelled boolean)';
		const roomExclude =
			'ALTER TABLE bookings ADD CONSTRAINT bookings_no_overlap EXCLUDE USING gist (room_id WITH =, during WITH &&)';

		it('creates EXCLUDE constraints with a created table', async () => {
			await source.query(`${bookings}; ${roomExclude}`);
			const { wanted } = await migrateAndCompare();
			expect(wanted.tables['public.bookings'].excludeConstraints).toEqual({
				bookings_no_overlap: {
					name: 'bookings_no_overlap',
					definition: 'EXCLUDE USING gist (room_id WITH =, during WITH &&)',
				},
			});
			// The index behind the constraint is not a separate index.
			expect(wanted.tables['public.bookings'].indexes).toEqual({});
		});

		it('adds, changes and drops EXCLUDE constraints on an existing table', async () => {
			for (const client of [source, target]) await client.query(bookings);
			await source.query(`
				${roomExclude};
				ALTER TABLE bookings ADD CONSTRAINT bookings_active_no_overlap
					EXCLUDE USING gist (room_id WITH =, during WITH &&) WHERE (cancelled IS NOT TRUE) DEFERRABLE INITIALLY DEFERRED;
			`);
			const added = await migrateAndCompare();
			expect(added.statements).toHaveLength(2);

			await source.query(
				'ALTER TABLE bookings DROP CONSTRAINT bookings_no_overlap; ALTER TABLE bookings ADD CONSTRAINT bookings_no_overlap EXCLUDE USING gist (during WITH &&)',
			);
			const changed = await migrateAndCompare();
			expect(changed.statements).toEqual([
				'ALTER TABLE "bookings" DROP CONSTRAINT "bookings_no_overlap";',
				'ALTER TABLE "bookings" ADD CONSTRAINT "bookings_no_overlap" EXCLUDE USING gist (during WITH &&);',
			]);

			await source.query('ALTER TABLE bookings DROP CONSTRAINT bookings_active_no_overlap');
			const dropped = await migrateAndCompare();
			expect(dropped.statements).toEqual(['ALTER TABLE "bookings" DROP CONSTRAINT "bookings_active_no_overlap";']);
		});

		it.each([
			['comparison', 'price > 0', 'price > 0'],
			['boolean column', 'active', 'active'],
			['function call', 'isfinite(starts_on)', 'isfinite(starts_on)'],
			['AND of comparisons', 'price > 0 AND price < 1000', '(price > 0) AND (price < 1000)'],
			['literal with a semicolon and parenthesis', `note <> 'a;b)'`, `note <> 'a;b)'::text`],
		])('keeps a CHECK constraint on a %s', async (_label, check, value) => {
			const table = 'CREATE TABLE products (price integer, active boolean, starts_on date, note text)';
			for (const client of [source, target]) await client.query(table);
			await source.query(`ALTER TABLE products ADD CONSTRAINT products_check CHECK (${check})`);
			const { wanted, statements } = await migrateAndCompare();
			expect(wanted.tables['public.products'].checkConstraints.products_check.value).toBe(value);
			expect(statements).toEqual([`ALTER TABLE "products" ADD CONSTRAINT "products_check" CHECK (${value});`]);
		});

		it('keeps CHECK constraints on a created table', async () => {
			await source.query(
				'CREATE TABLE products (active boolean CONSTRAINT products_active CHECK (active), price integer CONSTRAINT products_price CHECK (price > 0))',
			);
			await migrateAndCompare();
		});
	});
}
