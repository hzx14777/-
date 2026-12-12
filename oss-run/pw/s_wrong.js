const {boot,shot,go}=require('./lib');
(async()=>{
  const {b,p}=await boot();
  await go(p,'wrong');
  await shot(p,'C0-wrong-default');
  // 搜索
  const si=p.locator('input[placeholder*="搜索题干"]').first();
  await si.fill('ST-DBSCAN'); await p.waitForTimeout(1500);
  await shot(p,'C1-wrong-search');
  await si.fill(''); await p.waitForTimeout(1200);
  // 待攻克 / 已掌握
  await p.locator('button').filter({hasText:'待攻克'}).first().click().catch(()=>{});
  await p.waitForTimeout(1200); await shot(p,'C2-wrong-todo');
  await p.locator('button').filter({hasText:'已掌握'}).first().click().catch(()=>{});
  await p.waitForTimeout(1200); await shot(p,'C3-wrong-mastered');
  await p.locator('button').filter({hasText:/^全部$/}).first().click().catch(()=>{});
  await p.waitForTimeout(1000);
  // 排序下拉
  await p.locator('.yj-select, .ant-select, select').first().click().catch(()=>{});
  await p.waitForTimeout(900); await shot(p,'C4-wrong-sort-open',false);
  await p.keyboard.press('Escape'); await p.waitForTimeout(500);
  // 展开解析
  const ex=p.locator('button').filter({hasText:'展开解析'}).first();
  if(await ex.count()){ await ex.click(); await p.waitForTimeout(1200); await shot(p,'C5-wrong-expand'); }
  // 标记为已掌握（弹确认）
  const mk=p.locator('button').filter({hasText:'标记为已掌握'}).first();
  if(await mk.count()){ await mk.click(); await p.waitForTimeout(1500); await shot(p,'C6-wrong-mark',false);
    const body=(await p.locator('body').innerText()).replace(/\s+/g,' ');
    console.log('mark body:',body.slice(body.indexOf('错题本'),body.indexOf('错题本')+300));
    const cancel=p.locator('button').filter({hasText:/取消|暂不/}).first();
    if(await cancel.count()) await cancel.click().catch(()=>{});
  }
  await b.close(); console.log('wrong done');
})();
