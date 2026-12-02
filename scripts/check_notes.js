// Run from the ATMOSPHERE project root in a normal terminal (not this session):
//   node check_notes.js
require('dotenv').config();
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

(async () => {
  try {
    const r = await pool.query(
      `SELECT sku_root, title, description, mmw, plot_arc
       FROM titles
       WHERE description ILIKE $1 OR description ILIKE $2 OR description ILIKE $3
          OR mmw         ILIKE $1 OR mmw         ILIKE $2 OR mmw         ILIKE $3
          OR plot_arc    ILIKE $1 OR plot_arc    ILIKE $2 OR plot_arc    ILIKE $3
       ORDER BY sku_root`,
      ['%cineflix%', '%a&e%', '%a & e%']
    );
    console.log(`Matched ${r.rowCount} title(s):\n`);
    for (const row of r.rows) {
      console.log(`${row.sku_root}  ${row.title}`);
      if (row.description) console.log(`  description: ${row.description}`);
      if (row.mmw)         console.log(`  mmw: ${row.mmw}`);
      if (row.plot_arc)    console.log(`  plot_arc: ${row.plot_arc}`);
      console.log('');
    }
  } catch (e) {
    console.error('Query failed:', e.message);
  } finally {
    await pool.end();
  }
})();
