const {boot,go}=require('./lib');
(async()=>{
  const {b,p}=await boot();
  await go(p,'ai-bank',3200);
  const row=p.locator('tbody tr').filter({hasText:'已归档'}).first();
  const up=row.locator('button').filter({hasText:'上架'}).first();
  if(await up.count()){ await up.click({force:true}); await p.waitForTimeout(1800); console.log('restored'); }
  await go(p,'ai-bank',3000);
  console.log('STATS:',(await p.locator('body').innerText()).replace(/\s+/g,' ').match(/题库总量.*?来源命题任务/)?.[0]||'');
  await b.close();
})();
