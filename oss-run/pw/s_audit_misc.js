const {boot,shot,go,BASE}=require('./lib');
const close=async(p)=>{ await p.locator('.ant-modal-close,.ant-drawer-close').first().click({force:true}).catch(()=>{}); await p.keyboard.press('Escape').catch(()=>{}); await p.waitForTimeout(800); };
(async()=>{
  const {b,p}=await boot();
  await go(p,'audit',3200);
  await shot(p,'K0-audit-log');
  await p.locator('button').filter({hasText:'登录认证'}).first().click({force:true}).catch(()=>{});
  await p.waitForTimeout(1600); await shot(p,'K1-audit-filter-login');
  await p.locator('button').filter({hasText:/^全部$/}).first().click({force:true}).catch(()=>{});
  await p.waitForTimeout(1300);
  const si=p.locator('input[placeholder*="搜索操作人"]').first();
  if(await si.count()){ await si.fill('黄振轩'); await p.waitForTimeout(1700); await shot(p,'K2-audit-search'); await si.fill(''); await p.waitForTimeout(1200);} else console.log('no audit search');
  await p.locator('.ant-tabs-tab-btn').nth(1).click({force:true}); await p.waitForTimeout(2600);
  await shot(p,'K3-audit-events-tab');
  console.log('EVENTS ROW:',await p.evaluate(()=>{const rows=[...document.querySelectorAll('.ant-tabs-tabpane-active tbody tr')];return rows.length+' rows; first: '+(rows[0]?.innerText.replace(/\s+/g,' ').slice(0,160)||'')+' btns:'+(rows[0]?[...rows[0].querySelectorAll('button')].map(b=>b.innerText).join('/'):'')}));

  // 用户菜单
  await p.locator('.ant-avatar, .yj-avatar, [class*=avatar]').first().click({force:true}).catch(e=>console.log('ava',e.message.slice(0,40)));
  await p.waitForTimeout(1300); await shot(p,'L1-user-menu',false);
  console.log('USERMENU:',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(-180));
  await p.keyboard.press('Escape'); await p.waitForTimeout(600);

  // 404 路由
  await p.goto(BASE+'/yj/not-exist-page',{waitUntil:'load'}); await p.waitForTimeout(2600);
  await shot(p,'L2-404');
  console.log('404:',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(140,380));
  // 无效考试 ID
  await p.goto(BASE+'/yj/exam/e_notexist',{waitUntil:'load'}); await p.waitForTimeout(2600);
  await shot(p,'L3-invalid-exam-id');
  console.log('BADID:',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(140,420));
  await b.close(); console.log('done');
})();
