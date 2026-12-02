import os
from pathlib import Path
import subprocess
import sys
from urllib.parse import unquote, urlsplit


def _auth_sql(sql):
    uri = urlsplit(os.environ['PGDATABASE'])
    if uri.hostname not in ('localhost', '127.0.0.1', '::1') or uri.username != 'postgres' or uri.query:
        raise RuntimeError('Auth schema fixtures require the disposable loopback stack.')
    env = {**os.environ, 'PGHOST': uri.hostname, 'PGPORT': str(uri.port), 'PGDATABASE': 'postgres',
           'PGUSER': 'supabase_auth_admin', 'PGPASSWORD': unquote(uri.password)}
    return subprocess.check_output(['psql', '-XAtqw', '-v', 'ON_ERROR_STOP=1'], env=env, input=sql.encode())


def _expect_failure(snapshot, message):
    runner = Path(__file__).resolve().parents[1] / 'run.py'
    result = subprocess.run([sys.executable, runner, 'restore', snapshot], capture_output=True, text=True)
    if result.returncode == 0 or message not in result.stderr:
        raise RuntimeError('Restore did not report the expected Auth failure.')


def _source():
    _auth_sql('''
      ALTER TABLE auth.users ADD COLUMN retired_null text;
      ALTER TABLE auth.identities ADD COLUMN provider_marker text;
      UPDATE auth.identities SET provider_marker = 'synthetic identity field';
      CREATE TABLE auth.only_on_source(id bigint GENERATED ALWAYS AS IDENTITY);
      CREATE SEQUENCE auth.fixture_sequence;
      SELECT setval('auth.fixture_sequence', 73, false);
    ''')


def _target(snapshot):
    _auth_sql('''
      ALTER TABLE auth.users ADD COLUMN new_platform_field text NOT NULL DEFAULT 'new';
      CREATE TABLE auth.only_on_target(id uuid);
      CREATE SEQUENCE auth.fixture_sequence;
    ''')
    _expect_failure(snapshot, 'The target Auth schema cannot represent the saved accounts.')
    _auth_sql('''
      ALTER TABLE auth.identities ADD COLUMN provider_marker text;
      CREATE FUNCTION auth.change_fixture_identity() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN NEW.identity_data := NEW.identity_data || '{"changed":true}'::jsonb; RETURN NEW; END $$;
      CREATE TRIGGER change_fixture_identity BEFORE INSERT ON auth.identities
        FOR EACH ROW EXECUTE FUNCTION auth.change_fixture_identity();
      ALTER TABLE auth.identities ENABLE REPLICA TRIGGER change_fixture_identity;
    ''')
    _expect_failure(snapshot, 'Restored rows differ from the source snapshot.')
    _auth_sql('DROP TRIGGER change_fixture_identity ON auth.identities; DROP FUNCTION auth.change_fixture_identity();')
    print('Restore rejected an unrepresentable field and an altered identity.')


def _check():
    result = _auth_sql('''
      SELECT EXISTS (SELECT FROM auth.users WHERE new_platform_field = 'new')
         AND EXISTS (SELECT FROM auth.identities WHERE provider_marker = 'synthetic identity field')
         AND (SELECT last_value = 73 AND NOT is_called FROM auth.fixture_sequence);
    ''')
    if result.strip() != b't':
        raise RuntimeError('Restored Auth fields or sequence state differ from the fixture.')


if __name__ == '__main__':
    if sys.argv[1] == 'source':
        _source()
    elif sys.argv[1] == 'target':
        _target(sys.argv[2])
    else:
        _check()
