const {boot,shot,go}=require('./lib');
const close=async(p)=>{ await p.locator('.ant-modal-close,.ant-drawer-close').first().click({force:true}).catch(()=>{}); await p.keyboard.press('Escape').catch(()=>{}); await p.waitForTimeout(800); };
(async()=>{
  const {b,p}=await boot();
  // 1) 阅卷：采用 AI 建议分 + 手工给分
  await go(p,'grading',3200);
  const ai=p.locator('button').filter({hasText:/采用 AI 建议分/}).first();
  if(await ai.count()){ await ai.click({force:true}); await p.waitForTimeout(1400);
    const sc=p.locator('input[type=number], .ant-input-number-input').first();
    console.log('score after AI:',await sc.inputValue().catch(()=>'n/a'));
    await sc.fill('12').catch(async()=>{ await p.locator('input').nth(0).fill('12'); });
    await p.waitForTimeout(900); await shot(p,'H2-grading-manual-score');
    const txt=(await p.locator('body').innerText()).replace(/\s+/g,' ');
    console.log('GRADING2:',txt.slice(txt.indexOf('评分'),txt.indexOf('评分')+200));
  } else console.log('ai btn miss');
  await go(p,'grading',2500);

  // 2) 考试管理 - 下架确认
  await go(p,'manage',3200);
  await p.locator('.ant-tabs-tab-btn').nth(1).click({force:true}); await p.waitForTimeout(2200);
  const off=p.locator('.ant-tabs-tabpane-active button').filter({hasText:'下架'}).first();
  if(await off.count()){ await off.click({force:true}); await p.waitForTimeout(1700); await shot(p,'J6-manage-offline-confirm',false);
    const t=(await p.locator('body').innerText()).replace(/\s+/g,' ');
    console.log('OFFLINE DLG:',t.slice(-200));
    await p.locator('.ant-modal button,.ant-popconfirm button').filter({hasText:/取\s*消/}).first().click({force:true}).catch(()=>{});
    await p.keyboard.press('Escape'); await p.waitForTimeout(700);
  } else console.log('offline miss');

  // 3) 审计 - 跨平台事件报文
  await go(p,'audit',3000);
  await p.locator('.ant-tabs-tab-btn').nth(1).click({force:true}); await p.waitForTimeout(2200);
  const pk=p.locator('.ant-tabs-tabpane-active button').filter({hasText:'报文'}).first();
  if(await pk.count()){ await pk.click({force:true}); await p.waitForTimeout(1800); await shot(p,'K4-audit-payload');
    console.log('payload overlay',await p.locator('.ant-modal-wrap:visible,.ant-drawer-open').count()); await close(p);} 
  else console.log('payload miss');
  await b.close(); console.log('gaps done');
})();
