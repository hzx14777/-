const {boot,shot,go}=require('./lib');
const close=async(p)=>{ await p.locator('.ant-modal-close,.ant-drawer-close').first().click({force:true}).catch(()=>{}); await p.keyboard.press('Escape').catch(()=>{}); await p.waitForTimeout(900); };
(async()=>{
  const {b,p}=await boot();
  await go(p,'publish',3200);
  await shot(p,'G0-publish-default');
  console.log('ROW0:',await p.evaluate(()=>[...(document.querySelector('tbody tr')?.querySelectorAll('button')||[])].map(b=>b.innerText).join(',')));
  // 预览
  const pv=p.locator('tbody button').filter({hasText:/预\s*览/}).first();
  if(await pv.count()){ await pv.click({force:true}); await p.waitForTimeout(2500); await shot(p,'G1-publish-preview');
    console.log('preview overlay',await p.locator('.ant-modal-wrap:visible,.ant-drawer-open').count()); await close(p);}
  else console.log('no preview btn');
  // 发布考试
  const pb=p.locator('button').filter({hasText:/发布考试/}).first();
  if(await pb.count()){ await pb.click({force:true}); await p.waitForTimeout(2200); await shot(p,'G2-publish-form');
    console.log('FORM:',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(-800)); await close(p);}
  // 数据看板
  const db=p.locator('button').filter({hasText:'数据看板'}).first();
  if(await db.count()){ await db.click({force:true}); await p.waitForTimeout(2500); await shot(p,'G3-publish-dashboard'); await close(p);} 
  // 已发布考试管理
  await p.locator('.ant-tabs-tab').filter({hasText:/已发布考试管理/}).first().click({force:true});
  await p.waitForTimeout(2500); await shot(p,'G4-publish-manage-tab');
  console.log('MGR ROW BTNS:',await p.evaluate(()=>[...(document.querySelector('tbody tr')?.querySelectorAll('button')||[])].map(b=>b.innerText).join(',')));
  await b.close(); console.log('publish done');
})();
