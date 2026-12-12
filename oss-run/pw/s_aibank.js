const {boot,shot,go}=require('./lib');
(async()=>{
  const {b,p}=await boot();
  await go(p,'ai-bank',3200);
  await shot(p,'E0-aibank-default');
  // 行内按钮结构
  const inner=await p.evaluate(()=>{
    const tr=document.querySelector('tbody tr'); if(!tr) return 'no row';
    return [...tr.querySelectorAll('button')].map(b=>JSON.stringify(b.innerText)).join(' , ');
  });
  console.log('ROW BTNS:',inner);
  // 筛选下拉：题型
  await p.locator('.ant-select').nth(1).click().catch(e=>console.log('s1',e.message.slice(0,40)));
  await p.waitForTimeout(900); await shot(p,'E1-aibank-filter-open',false);
  await p.keyboard.press('Escape'); await p.waitForTimeout(600);
  // 关键词搜索
  const si=p.locator('input[placeholder*="题干"]').first();
  await si.fill('排序'); await p.waitForTimeout(1800); await shot(p,'E2-aibank-search');
  await si.fill(''); await p.waitForTimeout(1200);
  // 查询按钮
  await p.locator('button').filter({hasText:/查\s*看/}).first().click().catch(()=>{});
  await p.waitForTimeout(1600);
  // 行内详情
  const rv=p.locator('tbody button').filter({hasText:/查\s*看/}).first();
  if(await rv.count()){ await rv.click(); await p.waitForTimeout(2000); await shot(p,'E3-aibank-detail');
    console.log('drawer?', await p.locator('.ant-drawer, .ant-modal').count());
    await p.keyboard.press('Escape'); await p.waitForTimeout(1200);
  } else console.log('no row view');
  // 下架确认
  const off=p.locator('tbody button').filter({hasText:'下架'}).first();
  if(await off.count()){ await off.click({force:true}).catch(e=>console.log('off err',e.message.slice(0,60)));
    await p.waitForTimeout(1600); await shot(p,'E4-aibank-offline-confirm',false);
    console.log('pop?',(await p.locator('body').innerText()).replace(/\s+/g,' ').match(/确定要.{0,40}/)?.[0]||'none');
    await p.keyboard.press('Escape'); await p.waitForTimeout(800);
  } else console.log('no offline btn');
  await b.close(); console.log('aibank done');
})();
