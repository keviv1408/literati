import base64
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
from urllib.parse import parse_qsl, unquote, urlsplit

from errors import BackupError


_SQL = Path(__file__).resolve().parent
_PSQL = ['psql', '-X', '-qAtw', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=sqlstate']


class DatabaseError(BackupError):
    pass


def _environment():
    env = {**os.environ, 'PGCLIENTENCODING': 'UTF8', 'LC_ALL': 'C'}
    dbname = env.get('PGDATABASE', '')
    if dbname.startswith(('postgresql://', 'postgres://')):
        try:
            uri = urlsplit(dbname)
            fields = {'PGDATABASE': unquote(uri.path.lstrip('/')), 'PGHOST': uri.hostname,
                      'PGPORT': str(uri.port) if uri.port else None, 'PGUSER': uri.username,
                      'PGPASSWORD': uri.password}
            fields = {key: unquote(value) if key != 'PGDATABASE' else value
                      for key, value in fields.items() if value is not None}
            for key, value in parse_qsl(uri.query, strict_parsing=True):
                if key == 'host' and (uri.hostname or not value.startswith('/') or ',' in value):
                    raise ValueError
                if key not in ('sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'connect_timeout',
                               'application_name', 'channel_binding', 'host'):
                    raise ValueError
                fields[{'application_name': 'PGAPPNAME', 'connect_timeout': 'PGCONNECT_TIMEOUT',
                        'channel_binding': 'PGCHANNELBINDING'}.get(key, 'PG' + key.upper())] = value
            env.update(fields)
        except ValueError:
            raise DatabaseError('Invalid database URI or unsupported connection option.') from None
    host = env.get('PGHOST', '').lower().rstrip('.')
    loopback = ('localhost', '127.0.0.1', '::1')
    if host in loopback and env.get('PGHOSTADDR', host) in loopback:
        return env
    if host.startswith('/') and ',' not in host:
        return env

    # A DSN can request weaker TLS than the backup reader requires.
    env['PGSSLMODE'] = 'verify-full'
    env['PGGSSENCMODE'] = 'disable'
    if host.endswith('.pooler.supabase.com') or re.fullmatch(r'db\.[a-z0-9-]+\.supabase\.co', host):
        env['PGSSLROOTCERT'] = str(_SQL.parents[1] / 'backend/src/db/prod-ca-2021.crt')
    elif not env.get('PGSSLROOTCERT'):
        env['PGSSLROOTCERT'] = 'system'
    return env


def _run(args, env, action, **kwargs):
    result = subprocess.run(args, env=env, stderr=subprocess.PIPE, **kwargs)
    if result.returncode:
        code = re.search(rb'ERROR:\s+([A-Z0-9]{5})\b', result.stderr)
        state = code[1].decode() if code else None
        messages = {'P3001': 'The restore target already contains application or player data.',
                    'P3002': 'Restored rows differ from the source snapshot.',
                    'P3003': 'Restored permissions differ from the source snapshot.'}
        raise DatabaseError(messages.get(state, f'{action} failed' + (f' (SQLSTATE {state}).' if state else '.')))
    return result.stdout


def _capture_application(directory, env, dump, has_history):
    with tempfile.TemporaryDirectory(dir=directory) as temp:
        archive = Path(temp) / 'application.dump'
        schemas = ['--schema=public']
        if has_history:
            schemas.append('--schema=supabase_migrations')
        with archive.open('wb') as output:
            _run([*dump, '--format=custom', *schemas], env, 'Application dump', stdout=output)
        toc = _run(['pg_restore', '--list', str(archive)], env, 'Archive inventory', stdout=subprocess.PIPE)
        # Supabase owns these default grants. The final permission fingerprint checks the target's copies.
        managed = re.compile(rb'\bDEFAULT ACL public .+ supabase_admin$|\bSCHEMA - public \S+$')
        selected = Path(temp) / 'restore.list'
        selected.write_bytes(b'\n'.join(line for line in toc.splitlines() if not managed.search(line)) + b'\n')
        with (directory / 'application.sql').open('wb') as output:
            _run(['pg_restore', '--file=-', '--use-list', str(selected), str(archive)], env, 'Application export', stdout=output)


def capture(directory):
    env = _environment()
    with subprocess.Popen(_PSQL, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as holder:
        try:
            holder.stdin.write((_SQL / 'fingerprints.sql').read_bytes())
            holder.stdin.write(b"\nBEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL search_path = pg_catalog;\n")
            holder.stdin.write((_SQL / 'capture_catalog.sql').read_bytes())
            holder.stdin.flush()
            record = holder.stdout.readline()
            if not record:
                raise DatabaseError('Database snapshot or catalog capture failed.')
            catalog = json.loads(record)
            if catalog['missing_taunt']:
                raise DatabaseError('An active taunt has no matching Storage object.')
            if catalog['unsafe_writer']:
                raise DatabaseError('Unexpected elevated privileges on the application writer role.')
            dump = ['pg_dump', '--no-password', '--no-publications', '--no-subscriptions',
                    '--snapshot=' + catalog['snapshot']]
            _capture_application(directory, env, dump, catalog['has_history'])
            with (directory / 'auth.sql').open('wb') as output:
                _run([*dump, '--data-only', '--column-inserts', '--rows-per-insert=100',
                      '--schema=auth', '--exclude-table=auth.schema_migrations'],
                     env, 'Auth dump', stdout=output)
        finally:
            holder.stdin.close()
            holder.wait()
    (directory / 'roles.sql').write_text('\n'.join(catalog['role_sql']) + '\n', encoding='utf8')
    (directory / 'managed-triggers.sql').write_text('\n'.join(catalog['external_sql']) + '\n', encoding='utf8')
    (directory / 'storage.json').write_text(json.dumps(catalog['storage']), encoding='utf8')
    proof = {key: catalog[key] for key in ('tables', 'security')}
    (directory / 'database-proof.json').write_text(json.dumps(proof, sort_keys=True), encoding='utf8')


def restore(directory):
    proof = base64.b64encode((directory / 'database-proof.json').read_bytes()).decode('ascii')
    verify = f"""
      DO $$ DECLARE source jsonb := convert_from(decode('{proof}', 'base64'),'UTF8')::jsonb;
      BEGIN
        IF pg_temp.literati_fingerprints() IS DISTINCT FROM source->'tables' THEN RAISE SQLSTATE 'P3002'; END IF;
        IF pg_temp.literati_security() IS DISTINCT FROM source->>'security' THEN RAISE SQLSTATE 'P3003'; END IF;
      END $$;
      NOTIFY pgrst, 'reload schema';
      COMMIT;
    """
    with tempfile.TemporaryFile(dir=directory) as script:
        script.write(b'BEGIN;\n')
        parts = [_SQL / 'restore_guard.sql', directory / 'roles.sql', b'SET LOCAL session_replication_role = replica;',
                 directory / 'auth.sql', b'SET LOCAL session_replication_role = origin;', directory / 'application.sql',
                 directory / 'managed-triggers.sql', _SQL / 'fingerprints.sql', verify.encode()]
        for part in parts:
            if isinstance(part, Path):
                with part.open('rb') as section:
                    shutil.copyfileobj(section, script)
            else:
                script.write(part)
            script.write(b'\n')
        script.seek(0)
        _run(_PSQL, _environment(), 'Database restore', stdin=script, stdout=subprocess.DEVNULL)
