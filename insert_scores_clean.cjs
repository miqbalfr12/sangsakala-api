const pg = require('pg');
const pool = new pg.Pool({ user: 'postgres', host: 'localhost', database: 'sangsakala', password: 'Baelz12', port: 5432 });
async function run() {
  await pool.query("DELETE FROM score_records WHERE tahap = 'ADUAN - PEREMPAT FINAL' AND (category_id = '4fbc0e96-ff6e-468f-90a6-8cdd9fc358d1' OR category_id = '19cff398-0528-4db5-9c23-50dd2c5242a5')");
  const values = [
    ['5f908a30-cce0-4fc0-a99a-1b75e55565e4', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '19cff398-0528-4db5-9c23-50dd2c5242a5', 'ADUAN - PEREMPAT FINAL', 1, '{5,4,4,4,3,1}', 21],
    ['5f908a30-cce0-4fc0-a99a-1b75e55565e4', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '19cff398-0528-4db5-9c23-50dd2c5242a5', 'ADUAN - PEREMPAT FINAL', 2, '{5,4,4,4,4,0}', 21],
    ['98e863b4-4239-4e7d-a78b-09d311d06095', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '19cff398-0528-4db5-9c23-50dd2c5242a5', 'ADUAN - PEREMPAT FINAL', 1, '{5,5,4,4,4,2}', 24],
    ['98e863b4-4239-4e7d-a78b-09d311d06095', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '19cff398-0528-4db5-9c23-50dd2c5242a5', 'ADUAN - PEREMPAT FINAL', 2, '{5,5,4,4,3,1}', 22],
    ['9500ea14-75df-460f-90bf-86c345e8eb0a', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '19cff398-0528-4db5-9c23-50dd2c5242a5', 'ADUAN - PEREMPAT FINAL', 1, '{5,5,5,4,4,3}', 26],
    ['9500ea14-75df-460f-90bf-86c345e8eb0a', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '19cff398-0528-4db5-9c23-50dd2c5242a5', 'ADUAN - PEREMPAT FINAL', 2, '{5,5,5,5,5,3}', 28],
    ['dab52a89-2da4-44d4-b46f-df62d6397f5a', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '19cff398-0528-4db5-9c23-50dd2c5242a5', 'ADUAN - PEREMPAT FINAL', 1, '{5,3,3,2,2,2}', 17],
    ['dab52a89-2da4-44d4-b46f-df62d6397f5a', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '19cff398-0528-4db5-9c23-50dd2c5242a5', 'ADUAN - PEREMPAT FINAL', 2, '{5,4,4,4,3,3}', 23],
    ['aadcc875-082f-4d68-a9f5-e0866e3c019b', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '19cff398-0528-4db5-9c23-50dd2c5242a5', 'ADUAN - PEREMPAT FINAL', 1, '{5,5,4,4,4,3}', 25],
    ['aadcc875-082f-4d68-a9f5-e0866e3c019b', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '19cff398-0528-4db5-9c23-50dd2c5242a5', 'ADUAN - PEREMPAT FINAL', 2, '{5,5,4,4,4,4}', 26],
    ['228b7786-6167-45b0-a605-efdc9810c5c4', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '19cff398-0528-4db5-9c23-50dd2c5242a5', 'ADUAN - PEREMPAT FINAL', 1, '{5,5,4,4,3,3}', 24],
    ['228b7786-6167-45b0-a605-efdc9810c5c4', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '19cff398-0528-4db5-9c23-50dd2c5242a5', 'ADUAN - PEREMPAT FINAL', 2, '{5,5,5,5,4,3}', 27],
    ['0a221740-f8ae-4b41-831b-8e4783fb2e63', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '19cff398-0528-4db5-9c23-50dd2c5242a5', 'ADUAN - PEREMPAT FINAL', 1, '{5,4,4,4,3,3}', 23],
    ['0a221740-f8ae-4b41-831b-8e4783fb2e63', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '19cff398-0528-4db5-9c23-50dd2c5242a5', 'ADUAN - PEREMPAT FINAL', 2, '{5,5,4,4,3,3}', 24],
    ['8cb3a1a6-1d4a-453f-a9dc-ca218d6b349f', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '19cff398-0528-4db5-9c23-50dd2c5242a5', 'ADUAN - PEREMPAT FINAL', 1, '{5,4,4,3,3,2}', 20],
    ['8cb3a1a6-1d4a-453f-a9dc-ca218d6b349f', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '19cff398-0528-4db5-9c23-50dd2c5242a5', 'ADUAN - PEREMPAT FINAL', 2, '{4,4,3,3,2,2}', 18],
    ['87c32bad-9c7c-4672-bf3a-99609d0cb3de', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '4fbc0e96-ff6e-468f-90a6-8cdd9fc358d1', 'ADUAN - PEREMPAT FINAL', 1, '{5,4,4,4,4,3}', 24],
    ['87c32bad-9c7c-4672-bf3a-99609d0cb3de', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '4fbc0e96-ff6e-468f-90a6-8cdd9fc358d1', 'ADUAN - PEREMPAT FINAL', 2, '{5,5,5,4,3,3}', 25],
    ['1a67f05f-59c2-469e-819a-bc368e3333da', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '4fbc0e96-ff6e-468f-90a6-8cdd9fc358d1', 'ADUAN - PEREMPAT FINAL', 1, '{5,5,5,5,2,1}', 23],
    ['1a67f05f-59c2-469e-819a-bc368e3333da', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '4fbc0e96-ff6e-468f-90a6-8cdd9fc358d1', 'ADUAN - PEREMPAT FINAL', 2, '{5,5,5,5,4,4}', 28],
    ['686bd6d5-42ef-44c6-b568-bc11a9659691', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '4fbc0e96-ff6e-468f-90a6-8cdd9fc358d1', 'ADUAN - PEREMPAT FINAL', 1, '{5,5,4,4,4,3}', 25],
    ['686bd6d5-42ef-44c6-b568-bc11a9659691', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '4fbc0e96-ff6e-468f-90a6-8cdd9fc358d1', 'ADUAN - PEREMPAT FINAL', 2, '{5,4,4,4,3,2}', 22],
    ['9d9146d8-7678-4ae5-9f8f-f456d4156b6c', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '4fbc0e96-ff6e-468f-90a6-8cdd9fc358d1', 'ADUAN - PEREMPAT FINAL', 1, '{5,5,5,3,3,2}', 23],
    ['9d9146d8-7678-4ae5-9f8f-f456d4156b6c', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '4fbc0e96-ff6e-468f-90a6-8cdd9fc358d1', 'ADUAN - PEREMPAT FINAL', 2, '{5,5,4,4,2,0}', 20],
    ['6d2ad6db-daf8-4d15-970e-26c1face289a', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '4fbc0e96-ff6e-468f-90a6-8cdd9fc358d1', 'ADUAN - PEREMPAT FINAL', 1, '{5,5,4,4,3,1}', 22],
    ['6d2ad6db-daf8-4d15-970e-26c1face289a', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '4fbc0e96-ff6e-468f-90a6-8cdd9fc358d1', 'ADUAN - PEREMPAT FINAL', 2, '{5,5,4,4,3,2}', 23],
    ['ee405b5c-9e71-42d7-8c69-2f679e0fc8be', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '4fbc0e96-ff6e-468f-90a6-8cdd9fc358d1', 'ADUAN - PEREMPAT FINAL', 1, '{5,5,4,4,3,2}', 23],
    ['ee405b5c-9e71-42d7-8c69-2f679e0fc8be', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '4fbc0e96-ff6e-468f-90a6-8cdd9fc358d1', 'ADUAN - PEREMPAT FINAL', 2, '{5,5,4,4,4,2}', 24],
    ['f8a78ac7-c6b0-40e6-9f72-9f39203538e4', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '4fbc0e96-ff6e-468f-90a6-8cdd9fc358d1', 'ADUAN - PEREMPAT FINAL', 1, '{5,5,4,3,3,3}', 23],
    ['f8a78ac7-c6b0-40e6-9f72-9f39203538e4', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '4fbc0e96-ff6e-468f-90a6-8cdd9fc358d1', 'ADUAN - PEREMPAT FINAL', 2, '{5,4,4,4,4,3}', 24],
    ['9c77c72a-83da-4c9e-92f6-a61af6074f22', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '4fbc0e96-ff6e-468f-90a6-8cdd9fc358d1', 'ADUAN - PEREMPAT FINAL', 1, '{5,5,4,4,4,4}', 26],
    ['9c77c72a-83da-4c9e-92f6-a61af6074f22', 'baa9dfd4-010f-466a-b103-2c10b8f54fad', '4fbc0e96-ff6e-468f-90a6-8cdd9fc358d1', 'ADUAN - PEREMPAT FINAL', 2, '{5,5,5,5,5,4}', 29]
  ];
  for (const v of values) {
    await pool.query('INSERT INTO score_records (participant_id, event_id, category_id, tahap, rambahan_number, scores, total) VALUES ($1, $2, $3, $4, $5, $6, $7)', v);
  }
  console.log('Done inserting details!');
  pool.end();
}
run();
