const {boot,shot,go}=require('./lib');
(async()=>{
  const {b,p}=await boot();
  await go(p,'publish',3000);
  await p.locator('.ant-tabs-tab-btn').nth(1).click({force:true});
  await p.waitForTimeout(2500);
  await shot(p,'G4-publish-manage-tab');
  console.log('MGR:',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(400,1100));
  // 考试管理列表行内按钮
  console.log('MGR ROW BTNS:',await p.evaluate(()=>[...(document.querySelector('tbody tr')?.querySelectorAll('button')||[])].map(b=>b.innerText).join(',')));
  // 驳回 确认框（不执行）
  await p.locator('.ant-tabs-tab-btn').nth(0).click({force:true}); await p.waitForTimeout(1800);
  const rj=p.locator('tbody button').filter({hasText:'驳回'}).first();
  if(await rj.count()){ await rj.click({force:true}); await p.waitForTimeout(1600); await shot(p,'G5-publish-reject-confirm',false);
    console.log('REJECT DLG:',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(-200));
    await p.locator('.ant-modal button,.ant-popconfirm button').filter({hasText:/取\s*消/}).first().click({force:true}).catch(()=>{});
    await p.keyboard.press('Escape'); await p.waitForTimeout(800);
  } else console.log('no reject btn');
  // 审核状态筛选
  await p.locator('.ant-select').first().click({force:true}).catch(()=>{});
  await p.waitForTimeout(900); await shot(p,'G6-publish-filter-open',false);
  await p.keyboard.press('Escape');
  await b.close(); console.log('done');
})();
