import { migrate, pool } from '../db.js';

migrate((m) => console.log(m))
  .then((applied) => console.log(applied.length ? `done: ${applied.length} migration(s) applied` : 'database schema is up to date'))
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
