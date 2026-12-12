const {boot,shot,go}=require('./lib');
(async()=>{
  const {b,p}=await boot();
  await go(p,'workbench',3200);
  await p.locator('.yj-course-card, [class*=course-card]').first().click({force:true});
  await p.waitForTimeout(1800);
  await p.locator('.yj-chapter-item, [class*=chapter-item]').first().click({force:true});
  await p.waitForTimeout(1500);
  await p.locator('button').filter({hasText:/下一步/}).first().click({force:true});
  await p.waitForTimeout(2000);
  await shot(p,'N3-workbench-step2-params');
  const go2=p.locator('button').filter({hasText:'开始命题'}).first();
  if(await go2.count()){
    await go2.click({force:true});
    let done=false;
    for(let i=0;i<20;i++){
      await p.waitForTimeout(6000);
      const t=(await p.locator('body').innerText()).replace(/\s+/g,' ');
      const m=t.match(/审核入库|候选|通过|淘汰|生成中|命题中/);
      console.log('poll',i,(t.match(/\d+\s*\/\s*\d+|生成中|命题中|审核|候选题/g)||[]).slice(0,6).join(','));
      if(/审核入库|逐题|候选题/.test(t)&&!/生成中|命题中/.test(t)){ done=true; break; }
    }
    await shot(p,'N4-workbench-review');
    const t=(await p.locator('body').innerText()).replace(/\s+/g,' ');
    console.log('REVIEW:',t.slice(300,1200));
    console.log('done flag',done);
  } else console.log('no start btn');
  await b.close(); console.log('wb2 done');
})();
