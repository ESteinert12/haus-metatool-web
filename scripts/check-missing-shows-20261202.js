require('dotenv').config();
const fs = require('fs');
const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const raw = fs.readFileSync(process.argv[2], 'utf8');
const rows = raw.split(/\r/).map(l => l.trim()).filter(Boolean).map(l => {
  const cols = l.split(',').map(c => c.replace(/^"|"$/g, ''));
  return cols[6];
});

const counts = {};
for (const show of rows) {
  const s = (show || '').trim();
  if (!s) continue;
  counts[s] = (counts[s] || 0) + 1;
}

async function main() {
  const { rows: showRows } = await pool.query('SELECT name FROM shows');
  const known = new Set(showRows.map(r => r.name.trim().toLowerCase()));

  const missing = Object.entries(counts)
    .filter(([name]) => !known.has(name.toLowerCase()))
    .sort((a, b) => b[1] - a[1]);

  console.log(`${missing.length} distinct show names in the CSV with no match in shows table:\n`);
  let total = 0;
  for (const [name, n] of missing) {
    console.log(n, JSON.stringify(name));
    total += n;
  }
  console.log(`\nTotal episode rows affected: ${total}`);
  await pool.end();
}
main();
