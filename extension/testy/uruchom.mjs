// Wszystkie testy rozszerzenia (pliki *.spec.mjs lecą równolegle): node testy/uruchom.mjs
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const tu = fileURLToPath(new URL('.', import.meta.url));
const pliki = readdirSync(tu).filter((f) => f.endsWith('.spec.mjs')).map((f) => tu + f);
process.exit(spawnSync(process.execPath, ['--test', '--test-concurrency=4', '--test-timeout=30000', ...pliki], { stdio: 'inherit' }).status ?? 1);
