const {boot,shot,go}=require('./lib');
(async()=>{
  const {b,p}=await boot();
  await go(p,'manage',3200);
  await p.locator('.ant-tabs-tab-btn').nth(1).click({force:true}); await p.waitForTimeout(2200);
  // 精确点「全部」chip
  const chips=await p.locator('.ant-tabs-tabpane-active .yj-chip').allInnerTexts();
  console.log('CHIPS:',chips.join(' | '));
  await p.locator('.ant-tabs-tabpane-active .yj-chip').filter({hasText:/^全部/}).first().click({force:true});
  await p.waitForTimeout(1800);
  console.log('rows after 全部:',await p.locator('.ant-tabs-tabpane-active tbody tr').count());
  await shot(p,'J1b-manage-exam-tab-all');
  // 行内下架
  const off=p.locator('.ant-tabs-tabpane-active tbody tr button').filter({hasText:/^下\s*架$/}).first();
  console.log('off btn count',await off.count());
  if(await off.count()){ await off.click({force:true}); await p.waitForTimeout(1800); await shot(p,'J6-manage-offline-confirm',false);
    console.log('DLG TXT:',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(-230));
    await p.locator('.ant-modal button,.ant-popconfirm button').filter({hasText:/取\s*消/}).first().click({force:true}).catch(()=>{});
    await p.keyboard.press('Escape'); await p.waitForTimeout(700);}
  await b.close(); console.log('ok');
})();
