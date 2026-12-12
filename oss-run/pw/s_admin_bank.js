const {boot,shot,go}=require('./lib');
(async()=>{
  const {b,p}=await boot();
  // 准入资格
  await go(p,'admission');
  await shot(p,'D0-admission-default');
  const vg=p.locator('button').filter({hasText:'查看成绩单'}).first();
  if(await vg.count()){ await vg.click(); await p.waitForTimeout(2500); console.log('admission->url',p.url()); await shot(p,'D1-admission-score'); }
  // 分页
  await go(p,'admission');
  const pg=p.locator('.yj-pagination *, .ant-pagination-item').filter({hasText:'2'}).first();
  if(await pg.count()){ await pg.click().catch(()=>{}); await p.waitForTimeout(1200); await shot(p,'D2-admission-page2'); }

  // AI 题库
  await go(p,'ai-bank',3000);
  await shot(p,'E0-aibank-default');
  // 打开 学科 下拉
  await p.locator('.ant-select').filter({hasText:'学科'}).first().click().catch(e=>console.log('sel miss',e.message.slice(0,50)));
  await p.waitForTimeout(900); await shot(p,'E1-aibank-select-open',false);
  await p.keyboard.press('Escape'); await p.waitForTimeout(600);
  // 查询
  await p.locator('button').filter({hasText:/查\s*看/}).first().click().catch(e=>console.log('query miss',e.message.slice(0,50)));
  await p.waitForTimeout(1800); await shot(p,'E2-aibank-query');
  // 搜索关键词
  const si=p.locator('input[placeholder*="题干"]').first();
  if(await si.count()){ await si.fill('排序'); await p.waitForTimeout(1600); await shot(p,'E3-aibank-search'); await si.fill(''); await p.waitForTimeout(1000); }
  // 重置
  await p.locator('button').filter({hasText:/重\s*置/}).first().click().catch(()=>{});
  await p.waitForTimeout(1500);
  // 查看详情
  const v=p.locator('button').filter({hasText:/查\s*看/}).last();
  // 行内"查看"按钮：找表格里的
  const rowView=p.locator('tbody button').filter({hasText:'查看'}).first();
  if(await rowView.count()){ await rowView.click(); await p.waitForTimeout(1800); await shot(p,'E4-aibank-detail',false); await p.keyboard.press('Escape'); await p.waitForTimeout(700); }
  else console.log('rowView none');
  // 下架 确认框
  const off=p.locator('tbody button').filter({hasText:'下架'}).first();
  if(await off.count()){ await off.click(); await p.waitForTimeout(1500); await shot(p,'E5-aibank-offline-confirm',false);
    const c=p.locator('.ant-modal button, .ant-popconfirm button').filter({hasText:/取消/}).first();
    if(await c.count()) await c.click().catch(()=>{}); else await p.keyboard.press('Escape');
  }
  await b.close(); console.log('admission+aibank done');
})();
