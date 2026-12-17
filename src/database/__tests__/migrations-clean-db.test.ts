import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Aplica TODAS las migraciones de supabase/migrations, en orden, sobre una base PostgreSQL
 * recién creada y comprueba la tabla de marca (private.company_branding): estructura,
 * restricciones, RLS y permisos.
 *
 * Para que la prueba de permisos sea exigente, la base se crea con privilegios por defecto
 * "hostiles": toda tabla y secuencia nueva queda concedida a PUBLIC, anon, authenticated y
 * service_role (más que Supabase, que no concede a PUBLIC). Así, si una migración olvida
 * revocar alguno de ellos, la prueba falla; en un PostgreSQL vacío, sin esto, esos roles
 * nunca tendrían acceso y el olvido pasaría desapercibido.
 *
 * Necesita TEST_DATABASE_URL (usuario con permiso para crear bases y roles). Si además
 * CI_REQUIRE_DATABASE=1, la ausencia de la URL es un error en lugar de omitir la prueba.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const requireDatabase = process.env.CI_REQUIRE_DATABASE === '1';
const MIGRATIONS_DIR = path.resolve(process.cwd(), 'supabase/migrations');
const BRANDING_MIGRATION = '20261215000100_company_branding.sql';
const ACCOUNTING_REVOKE_MIGRATION = '20261216000100_revoke_public_accounting.sql';
const RESTRICTED_ROLES = ['anon', 'authenticated', 'service_role'] as const;
const TABLE_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] as const;

describe('CI: TEST_DATABASE_URL', () => {
  it.runIf(requireDatabase)('está definida cuando CI_REQUIRE_DATABASE=1', () => {
    expect(adminUrl, 'Define TEST_DATABASE_URL para ejecutar las pruebas de migraciones').toBeTruthy();
  });
});

describe.skipIf(!adminUrl)('Migraciones en PostgreSQL limpio', () => {
  const dbName = `aysunat_migrations_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let files: string[] = [];
  const applied: string[] = [];

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    await admin(async (client) => {
      await client.query(`CREATE DATABASE ${dbName}`);
      // Roles que existen en Supabase y que las migraciones mencionan en sus REVOKE.
      await client.query(`DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
        END $$;`);
    });

    const url = new URL(adminUrl!);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString(), max: 4 });

    // Privilegios por defecto hostiles (ver comentario inicial).
    await pool.query(`
      ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO PUBLIC, anon, authenticated, service_role;
      ALTER DEFAULT PRIVILEGES GRANT ALL ON SEQUENCES TO PUBLIC, anon, authenticated, service_role;
    `);

    files = (await readdir(MIGRATIONS_DIR)).filter((file) => file.endsWith('.sql')).sort();
    for (const file of files) {
      const sql = await readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
      try {
        await pool.query(sql);
      } catch (error) {
        throw new Error(`La migración ${file} falló en una base limpia: ${(error as Error).message}`);
      }
      applied.push(file);
    }
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (adminUrl) await admin((client) => client.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`));
  });

  it('aplica todas las migraciones en orden, incluida la de marca', () => {
    expect(files.length).toBeGreaterThan(0);
    expect(applied).toEqual(files);
    expect(files).toContain(BRANDING_MIGRATION);
  });

  it('crea todas las tablas que declaran las migraciones', async () => {
    const declared = new Set<string>();
    for (const file of files) {
      const sql = await readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
      for (const match of sql.matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+([a-z_][a-z0-9_.]*)/gi)) {
        const name = match[1].toLowerCase();
        declared.add(name.includes('.') ? name : `public.${name}`);
      }
    }
    const missing: string[] = [];
    for (const table of declared) {
      const { rows } = await pool.query<{ ok: boolean }>('SELECT to_regclass($1) IS NOT NULL AS ok', [table]);
      if (!rows[0].ok) missing.push(table);
    }
    expect(missing).toEqual([]);
    expect(declared).toContain('private.company_branding');
  });

  it('company_branding tiene las columnas, tipos y nulabilidad esperados', async () => {
    const { rows } = await pool.query<{ column_name: string; data_type: string; is_nullable: string }>(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = 'private' AND table_name = 'company_branding' ORDER BY ordinal_position`,
    );
    expect(rows.map((r) => [r.column_name, r.data_type, r.is_nullable])).toEqual([
      ['company_id', 'uuid', 'NO'],
      ['settings', 'jsonb', 'NO'],
      ['logo_data', 'bytea', 'YES'],
      ['logo_mime', 'character varying', 'YES'],
      ['logo_width', 'integer', 'YES'],
      ['logo_height', 'integer', 'YES'],
      ['logo_size', 'integer', 'YES'],
      ['logo_sha256', 'character', 'YES'],
      ['logo_updated_at', 'timestamp with time zone', 'YES'],
      ['updated_by', 'uuid', 'YES'],
      ['created_at', 'timestamp with time zone', 'NO'],
      ['updated_at', 'timestamp with time zone', 'NO'],
    ]);
  });

  it('company_branding tiene clave primaria, claves foráneas y CHECK', async () => {
    const { rows } = await pool.query<{ conname: string; contype: string; def: string; confdeltype: string; ref: string | null }>(
      `SELECT conname, contype, pg_get_constraintdef(oid) AS def, confdeltype, confrelid::regclass::text AS ref
         FROM pg_constraint WHERE conrelid = 'private.company_branding'::regclass ORDER BY conname`,
    );
    const byType = (type: string) => rows.filter((r) => r.contype === type);
    expect(byType('p').map((r) => r.def)).toEqual(['PRIMARY KEY (company_id)']);
    const fks = Object.fromEntries(byType('f').map((r) => [r.def.match(/^FOREIGN KEY \((\w+)\)/)![1], r]));
    expect(fks.company_id.ref).toBe('companies');
    expect(fks.company_id.confdeltype).toBe('c'); // ON DELETE CASCADE
    expect(fks.updated_by.ref).toBe('private.app_users');
    expect(fks.updated_by.confdeltype).toBe('n'); // ON DELETE SET NULL
    expect(byType('c').map((r) => r.conname).sort()).toEqual(['chk_company_branding_logo', 'chk_company_branding_settings']);
  });

  it('company_branding tiene RLS activado y ninguna política que abra acceso', async () => {
    const { rows } = await pool.query<{ rls: boolean; policies: number }>(
      `SELECT c.relrowsecurity AS rls,
              (SELECT count(*)::int FROM pg_policies WHERE schemaname = 'private' AND tablename = 'company_branding') AS policies
         FROM pg_class c WHERE c.oid = 'private.company_branding'::regclass`,
    );
    expect(rows[0]).toEqual({ rls: true, policies: 0 });
  });

  it('ni PUBLIC ni anon, authenticated o service_role tienen privilegios sobre la tabla', async () => {
    const { rows: acl } = await pool.query<{ grantee: string; privilege_type: string }>(
      `SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee, a.privilege_type
         FROM pg_class c, aclexplode(c.relacl) a
        WHERE c.oid = 'private.company_branding'::regclass AND a.grantee <> c.relowner`,
    );
    expect(acl).toEqual([]);

    for (const role of ['public', ...RESTRICTED_ROLES]) {
      for (const privilege of TABLE_PRIVILEGES) {
        const { rows } = await pool.query<{ ok: boolean }>(
          `SELECT has_table_privilege($1, 'private.company_branding', $2) AS ok`, [role, privilege],
        );
        expect(rows[0].ok, `${role} no debería tener ${privilege}`).toBe(false);
      }
      const { rows: schema } = await pool.query<{ ok: boolean }>(`SELECT has_schema_privilege($1, 'private', 'USAGE') AS ok`, [role]);
      expect(schema[0].ok, `${role} no debería poder usar el esquema private`).toBe(false);
    }
  });

  it('las consultas como anon o authenticated son rechazadas', async () => {
    const client = await pool.connect();
    try {
      for (const role of ['anon', 'authenticated'] as const) {
        await client.query('BEGIN');
        await client.query(`SET LOCAL ROLE ${role}`);
        await expect(client.query('SELECT * FROM private.company_branding')).rejects.toMatchObject({ code: '42501' });
        await client.query('ROLLBACK');
      }
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });

  it('ninguna tabla del esquema private queda concedida a PUBLIC ni a roles de Supabase', async () => {
    const { rows } = await pool.query<{ table: string; grantee: string }>(
      `SELECT c.relname AS table, CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(c.relacl) a
        WHERE n.nspname = 'private' AND c.relkind IN ('r', 'p', 'S') AND a.grantee <> c.relowner
        ORDER BY 1, 2`,
    );
    expect(rows).toEqual([]);
  });

  it('las cinco tablas contables no conceden nada a PUBLIC ni a roles de Supabase', async () => {
    const tables = [
      'private.accounting_fiscal_years',
      'private.accounting_periods',
      'private.accounting_journal_entries',
      'private.accounting_journal_entry_lines',
      'private.accounting_annual_closes',
    ];
    for (const table of tables) {
      const { rows: acl } = await pool.query<{ grantee: string; privilege_type: string }>(
        `SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee, a.privilege_type
           FROM pg_class c, aclexplode(c.relacl) a
          WHERE c.oid = $1::regclass AND a.grantee <> c.relowner`,
        [table],
      );
      expect(acl, `${table} no debería conceder privilegios`).toEqual([]);
      for (const role of ['public', ...RESTRICTED_ROLES]) {
        for (const privilege of TABLE_PRIVILEGES) {
          const { rows } = await pool.query<{ ok: boolean }>(`SELECT has_table_privilege($1, $2, $3) AS ok`, [role, table, privilege]);
          expect(rows[0].ok, `${role} no debería tener ${privilege} en ${table}`).toBe(false);
        }
      }
    }
  });

  it('la migración de cierre contable puede reejecutarse', async () => {
    await pool.query(await readFile(path.join(MIGRATIONS_DIR, ACCOUNTING_REVOKE_MIGRATION), 'utf8'));
    expect(files).toContain(ACCOUNTING_REVOKE_MIGRATION);
  });

  describe('restricciones y comportamiento', () => {
    let companyId: string;
    const png = Buffer.alloc(100, 1);

    beforeAll(async () => {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO companies (ruc, legal_name, tax_regime, ubigeo, department, province, district, address_line)
         VALUES ('20100066603', 'EMPRESA CI S.A.C.', 'RMT', '150101', 'LIMA', 'LIMA', 'LIMA', 'AV. PRUEBA 123') RETURNING id`,
      );
      companyId = rows[0].id;
    });

    const insert = (values: Record<string, unknown>) => {
      const columns = ['company_id', ...Object.keys(values)];
      const params = [companyId, ...Object.values(values)];
      return pool.query(
        `INSERT INTO private.company_branding (${columns.join(', ')}) VALUES (${params.map((_, i) => `$${i + 1}`).join(', ')})`,
        params,
      );
    };
    const validLogo = {
      logo_data: png, logo_mime: 'image/png', logo_size: png.length,
      logo_width: 160, logo_height: 64, logo_sha256: 'a'.repeat(64),
    };

    it('rechaza ajustes inválidos y logos fuera de las reglas', async () => {
      const violation = { code: '23514' };
      await expect(insert({ settings: '[]' })).rejects.toMatchObject(violation);
      await expect(insert({ settings: JSON.stringify({ bankAccounts: {} }) })).rejects.toMatchObject(violation);
      await expect(insert({ settings: JSON.stringify({ bankAccounts: [{}, {}, {}, {}, {}] }) })).rejects.toMatchObject(violation);
      await expect(insert({ ...validLogo, logo_mime: 'image/gif' })).rejects.toMatchObject(violation);
      await expect(insert({ ...validLogo, logo_size: 99 })).rejects.toMatchObject(violation);
      await expect(insert({ ...validLogo, logo_width: 10 })).rejects.toMatchObject(violation);
      await expect(insert({ ...validLogo, logo_sha256: 'Z'.repeat(64) })).rejects.toMatchObject(violation);
      await expect(insert({ logo_mime: 'image/png' })).rejects.toMatchObject(violation);
    });

    it('acepta una marca válida con los valores por defecto', async () => {
      await insert({ ...validLogo, settings: JSON.stringify({ primaryColor: '#123456', bankAccounts: [{}, {}, {}, {}] }) });
      const { rows } = await pool.query(`SELECT settings, logo_size FROM private.company_branding WHERE company_id = $1`, [companyId]);
      expect(rows[0]).toMatchObject({ logo_size: 100, settings: { primaryColor: '#123456' } });
    });

    it('volver a ejecutar la migración de marca no falla ni borra datos', async () => {
      await pool.query(await readFile(path.join(MIGRATIONS_DIR, BRANDING_MIGRATION), 'utf8'));
      const { rows } = await pool.query(`SELECT count(*)::int AS n FROM private.company_branding`);
      expect(rows[0].n).toBe(1);
      const { rows: acl } = await pool.query(
        `SELECT 1 FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = 'private.company_branding'::regclass AND a.grantee <> c.relowner`,
      );
      expect(acl).toEqual([]);
    });

    it('al borrar la empresa se borra su marca (ON DELETE CASCADE)', async () => {
      await pool.query(`DELETE FROM companies WHERE id = $1`, [companyId]);
      const { rows } = await pool.query(`SELECT count(*)::int AS n FROM private.company_branding WHERE company_id = $1`, [companyId]);
      expect(rows[0].n).toBe(0);
    });
  });
});
