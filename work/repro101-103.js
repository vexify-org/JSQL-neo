const Database = require('../lib/database');
const { executeSQL } = require('../lib/sql');

async function q(db, label, sql) {
  console.log('---', label);
  try {
    const res = await executeSQL(db, sql);
    console.log('cols:', JSON.stringify(res.columns));
    console.log('rows:', JSON.stringify(res.rows));
  } catch (e) { console.log('ERR', e.message); }
}

(async () => {
  const db = new Database(':memory:', { autoSave: false });
  await executeSQL(db, 'CREATE TABLE t (id INT, v INT)');
  await executeSQL(db, 'INSERT INTO t VALUES (1,10),(2,20),(3,30)');

  await q(db, '#101 inner', 'SELECT t.id, b.id AS bid FROM t JOIN t b ON t.id = b.id');
  await q(db, '#101 left', 'SELECT t.id, b.id AS bid FROM t LEFT JOIN t b ON t.id = b.id');
  await q(db, '#101 both noalias', 'SELECT t.id FROM t JOIN t ON t.id = t.id');
  await q(db, '#101 alias first', 'SELECT a.id, b.id FROM t a JOIN t b ON a.id = b.id');

  await executeSQL(db, 'CREATE TABLE w (id INT, g TEXT, v INT)');
  await executeSQL(db, "INSERT INTO w VALUES (1,'a',10),(2,'a',20),(3,'a',20),(4,'a',30),(5,'b',5)");
  await q(db, '#102 percent_rank', "SELECT id, PERCENT_RANK() OVER (ORDER BY v) AS pr FROM w WHERE g='a' ORDER BY id");
  await q(db, '#102 cume_dist', "SELECT id, CUME_DIST() OVER (ORDER BY v) AS cd FROM w WHERE g='a' ORDER BY id");
  await q(db, '#102 pr multi', 'SELECT id, PERCENT_RANK() OVER (PARTITION BY g ORDER BY v) AS pr FROM w ORDER BY g,id');

  await executeSQL(db, 'CREATE TABLE n (id INT, v INT)');
  await executeSQL(db, 'INSERT INTO n VALUES (1,10),(2,NULL),(3,30),(4,NULL),(5,20)');
  await q(db, '#103 plain desc', 'SELECT id, v FROM n ORDER BY v DESC, id');
  await q(db, '#103 plain asc', 'SELECT id, v FROM n ORDER BY v ASC, id');
  await q(db, '#103 win desc', 'SELECT id, v, LAG(v) OVER (ORDER BY v DESC) AS lg FROM n ORDER BY id');
  await q(db, '#103 rownum desc', 'SELECT id, v, ROW_NUMBER() OVER (ORDER BY v DESC) AS rn FROM n ORDER BY id');
})();
