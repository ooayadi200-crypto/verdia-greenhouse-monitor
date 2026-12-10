// Copies SQL migrations next to the bundled server so `node dist/index.js` can run them.
import { cpSync, mkdirSync } from 'node:fs';
mkdirSync('dist/migrations', { recursive: true });
cpSync('src/migrations', 'dist/migrations', { recursive: true });
console.log('copied migrations -> dist/migrations');
