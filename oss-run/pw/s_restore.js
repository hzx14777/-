const {boot,shot,go}=require('./lib');
(async()=>{
  const {b,p}=await boot();
  await go(p,'ai-bank',3000);
  const up=p.locator('tbody button').filter({hasText:'上架'}).first();
  if(await up.count()){ await up.click({force:true}); await p.waitForTimeout(1600);
    console.log('TOAST:',(await p.locator('body').innerText()).replace(/\s+/g,' ').match(/已上架}|已上架/)?'上架成功':'?'); }
  const stats=await p.evaluate(()=>document.querySelector('.yj-stat, .ant-card')?.innerText?.replace(/\s+/g,' ').slice(0,120)||'');
  console.log((await p.locator('body').innerText()).replace(/\s+/g,' ').slice(200,420));
  await b.close();
})();
