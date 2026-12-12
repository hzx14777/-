const {boot,shot,go}=require('./lib');
(async()=>{
  const {b,p}=await boot();
  await go(p,'hall');
  await shot(p,'B0-hall-all');
  for(const [k,t] of [['B1','待完成'],['B2','已完成'],['B3','未解锁']]){
    await p.locator('.yj-chip').filter({hasText:t}).first().click().catch(e=>console.log('miss',t,e.message.slice(0,50)));
    await p.waitForTimeout(1300);
    await shot(p,k+'-hall-filter-'+({'B1':'todo','B2':'done','B3':'locked'}[k]));
  }
  await p.locator('.yj-chip').filter({hasText:'全部'}).first().click().catch(()=>{});
  await p.waitForTimeout(1200);
  // 查看成绩 按钮
  const vg=p.locator('button').filter({hasText:'查看成绩'}).first();
  if(await vg.count()){ await vg.click(); await p.waitForTimeout(2500); await shot(p,'B4-hall-view-score'); console.log('viewScore url',p.url()); await go(p,'hall'); }
  // 进入考试
  const en=p.locator('button').filter({hasText:'进入考试'}).first();
  if(await en.count()){
    await en.click(); await p.waitForTimeout(3000);
    console.log('enterExam url',p.url());
    console.log('enterExam body',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(0,400));
    await shot(p,'B5-hall-exam-start');
  }
  await b.close();
})();
