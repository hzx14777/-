const {boot,shot,go,BASE}=require('./lib');
const close=async(p)=>{ await p.locator('.ant-modal-close,.ant-drawer-close').first().click({force:true}).catch(()=>{}); await p.keyboard.press('Escape').catch(()=>{}); await p.waitForTimeout(900); };
(async()=>{
  const {b,p}=await boot();
  await go(p,'manage',3200);
  await p.locator('.ant-tabs-tab-btn').nth(1).click({force:true}); await p.waitForTimeout(2200);
  // 搜索考试名称
  const si=p.locator('input[placeholder*="搜索考试名称"]').first();
  if(await si.count()){ await si.fill('Python'); await p.waitForTimeout(1700); await shot(p,'J3-manage-search'); await si.fill(''); await p.waitForTimeout(1000);}
  // chips 已下架
  await p.locator('.yj-chip').filter({hasText:'已下架'}).first().click({force:true}).catch(()=>{});
  await p.waitForTimeout(1500); await shot(p,'J4-manage-filter-offline');
  await p.locator('.yj-chip').filter({hasText:/^全部/}).first().click({force:true}).catch(()=>{});
  await p.waitForTimeout(1500);
  // 看板
  const kb=p.locator('tbody button, .yj-btn').filter({hasText:'看板'}).first();
  if(await kb.count()){ await kb.click({force:true}); await p.waitForTimeout(2600); await shot(p,'J5-manage-kanban'); console.log('kanban overlay',await p.locator('.ant-modal-wrap:visible,.ant-drawer-open').count()); await close(p);} else console.log('no kanban');
  // 下架确认（取消）
  const off=p.locator('tbody button, a, .yj-btn').filter({hasText:'下架'}).first();
  if(await off.count()){ await off.click({force:true}); await p.waitForTimeout(1600); await shot(p,'J6-manage-offline-confirm',false);
    console.log('OFFLINE DLG:',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(-180));
    await p.locator('.ant-modal button,.ant-popconfirm button').filter({hasText:/取\s*消|取消/}).first().click({force:true}).catch(()=>{});
    await p.keyboard.press('Escape'); await p.waitForTimeout(800);} else console.log('no offline');
  await b.close(); console.log('manage done');
})();
