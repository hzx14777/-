const {boot,go}=require('./lib');
(async()=>{
  const {b,p}=await boot();
  await go(p,'ai-bank',3200);
  console.log('STATS:',(await p.locator('body').innerText()).replace(/\s+/g,' ').match(/题库总量.*?来源命题任务/)?.[0]||'');
  // 找已归档行，看是否可上架
  const r=await p.evaluate(()=>{
    const rows=[...document.querySelectorAll('.ant-tabs-tabpane-active tbody tr, tbody tr')];
    const hit=rows.filter(x=>/已归档/.test(x.innerText));
    return hit.slice(0,2).map(x=>x.innerText.replace(/\s+/g,' ').slice(0,120)+' ||BTN:'+[...x.querySelectorAll('button')].map(b=>b.innerText).join('/'));
  });
  console.log(r.join('\n'));
  await b.close();
})();
