const { Pool } = require('pg');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

pool.on('error', (error) => {
  console.error('Ошибка подключения к PostgreSQL:', error.message);
});

module.exports = pool;
