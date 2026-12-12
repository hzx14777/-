const {boot,shot,go,BASE}=require('./lib');
(async()=>{
  const {b,p}=await boot();
  // 考试管理 - 试卷库
  await go(p,'manage',3200);
  await shot(p,'J0-manage-paper-tab');
  console.log('PAPER ROW:',await p.evaluate(()=>[...(document.querySelector('tbody tr')?.querySelectorAll('button')||[])].map(b=>b.innerText).join(',')));
  await p.locator('.ant-tabs-tab-btn').nth(1).click({force:true}); await p.waitForTimeout(2400);
  await shot(p,'J1-manage-exam-tab');
  console.log('EXAM ROW:',await p.evaluate(()=>[...(document.querySelector('tbody tr')?.querySelectorAll('button')||[])].map(b=>b.innerText).join(',')));
  // 状态筛选
  await p.locator('.ant-select').first().click({force:true}).catch(()=>{});
  await p.waitForTimeout(900); await shot(p,'J2-manage-filter-open',false); await p.keyboard.press('Escape'); await p.waitForTimeout(600);
  // 搜索
  const si=p.locator('input[placeholder*="搜索试卷"]').first();
  if(await si.count()){ await si.fill('Python'); await p.waitForTimeout(1800); await shot(p,'J3-manage-search'); await si.fill(''); await p.waitForTimeout(1000); }

  // 审计与事件
  await go(p,'audit',3200);
  await shot(p,'K0-audit-log');
  await p.locator('button').filter({hasText:'登录认证'}).first().click({force:true}).catch(()=>{});
  await p.waitForTimeout(1600); await shot(p,'K1-audit-filter-login');
  await p.locator('button').filter({hasText:/^全部$/}).first().click({force:true}).catch(()=>{});
  await p.waitForTimeout(1200);
  const si2=p.locator('input[placeholder*="搜索操作人"]').first();
  if(await si2.count()){ await si2.fill('黄振轩'); await p.waitForTimeout(1700); await shot(p,'K2-audit-search'); await si2.fill(''); await p.waitForTimeout(1000); }
  await p.locator('.ant-tabs-tab-btn').nth(1).click({force:true}); await p.waitForTimeout(2400);
  await shot(p,'K3-audit-events-tab');

  // 用户菜单
  await p.locator('.ant-avatar, .yj-avatar').first().click({force:true}).catch(e=>console.log('ava',e.message.slice(0,40)));
  await p.waitForTimeout(1200); await shot(p,'L1-user-menu',false);
  console.log('MENU:',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(-200));
  await p.keyboard.press('Escape'); await p.waitForTimeout(500);

  // 404
  await p.goto(BASE+'/yj/not-exist-page',{waitUntil:'load'}); await p.waitForTimeout(2500);
  await shot(p,'L2-404');
  console.log('404 BODY:',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(150,400));
  // 无效详情 ID
  await p.goto(BASE+'/yj/exam/e_notexist',{waitUntil:'load'}); await p.waitForTimeout(2500);
  await shot(p,'L3-invalid-exam-id');
  console.log('BADID:',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(150,450));
  await b.close(); console.log('done');
})();
