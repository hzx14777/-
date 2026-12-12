const {boot,shot,go}=require('./lib');
const close=async(p)=>{ await p.locator('.ant-modal-close,.ant-drawer-close').first().click({force:true}).catch(()=>{}); await p.keyboard.press('Escape').catch(()=>{}); await p.waitForTimeout(900); };
(async()=>{
  const {b,p}=await boot();
  // 阅卷中心
  await go(p,'grading',3200);
  await shot(p,'H0-grading-default');
  console.log('GRADING TXT:',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(330,1200));
  const ai=p.locator('button').filter({hasText:/采用 AI 建议分/}).first();
  if(await ai.count()){ await ai.click({force:true}); await p.waitForTimeout(1500); await shot(p,'H1-grading-ai-applied'); }
  else console.log('no ai btn');

  // 成绩中心
  await go(p,'scores',3500);
  await shot(p,'I0-scores-default');
  // 查询
  await p.locator('button').filter({hasText:/查\s*询/}).first().click({force:true}).catch(()=>{});
  await p.waitForTimeout(1800); await shot(p,'I1-scores-query');
  // 详情
  const dt=p.locator('tbody button').filter({hasText:'详情'}).first();
  if(await dt.count()){ await dt.click({force:true}); await p.waitForTimeout(2200); await shot(p,'I2-scores-detail');
    console.log('detail?',await p.locator('.ant-modal-wrap:visible,.ant-drawer-open').count()); await close(p);} else console.log('no detail');
  // 同步记录
  const sy=p.locator('button').filter({hasText:'同步记录'}).first();
  if(await sy.count()){ await sy.click({force:true}); await p.waitForTimeout(2200); await shot(p,'I3-scores-sync-log'); await close(p);} 
  // 推送选中
  const cb=p.locator('tbody .ant-checkbox-input').first();
  if(await cb.count()){ await cb.check({force:true}); await p.waitForTimeout(900);
    const ps=p.locator('button').filter({hasText:'推送选中'}).first();
    if(await ps.count()){ await ps.click({force:true}); await p.waitForTimeout(2000); await shot(p,'I4-scores-push');
      console.log('PUSH:',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(-260)); await close(p);} }
  await b.close(); console.log('done');
})();
