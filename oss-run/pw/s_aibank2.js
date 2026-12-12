const {boot,shot,go}=require('./lib');
const closeAll=async(p)=>{
  await p.locator('.ant-drawer-close, .ant-modal-close').first().click({force:true}).catch(()=>{});
  await p.keyboard.press('Escape').catch(()=>{});
  await p.waitForTimeout(900);
};
(async()=>{
  const {b,p}=await boot();
  await go(p,'ai-bank',3200);
  // 打开行内详情
  await p.locator('tbody button').filter({hasText:/查\s*看/}).first().click({force:true});
  await p.waitForTimeout(2200);
  const has=await p.locator('.ant-drawer-open, .ant-modal-wrap:visible').count();
  console.log('detail open:',has);
  await shot(p,'E3-aibank-detail');
  await closeAll(p);
  console.log('after close overlays:',await p.locator('.ant-drawer-open').count());
  // 下架确认
  const off=p.locator('tbody button').filter({hasText:'下架'}).first();
  await off.click({force:true}).catch(e=>console.log('off',e.message.slice(0,50)));
  await p.waitForTimeout(1600);
  await shot(p,'E4-aibank-offline-confirm',false);
  console.log('BODY:',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(-260));
  await p.keyboard.press('Escape'); await p.waitForTimeout(700);
  await closeAll(p);
  // 分页
  await p.locator('.ant-pagination-item-2').first().click().catch(e=>console.log('pg',e.message.slice(0,40)));
  await p.waitForTimeout(1600); await shot(p,'E5-aibank-page2');
  await b.close(); console.log('done');
})();
