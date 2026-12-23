import { Pool } from 'pg';

// Create a single instance of the PostgreSQL pool (DATABASE_STRING is checked at startup, src/lib/env.ts)
const pool = new Pool({
  connectionString: process.env.DATABASE_STRING,
  // You can add other pool configurations here, e.g., max, idleTimeoutMillis
});

// Add an error listener to the pool
pool.on('error', (err, client) => {
  console.error('Unexpected error on idle client', err);
  process.exit(-1); // Exit the process if a critical error occurs
});

export default pool;
