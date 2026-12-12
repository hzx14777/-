const {boot,shot,go,BASE}=require('./lib');
(async()=>{
  const b=await require('playwright').chromium.launch({headless:true});
  const ctx=await b.newContext({viewport:{width:1512,height:980}});
  const p=await ctx.newPage();
  // 忘记密码
  await p.goto(BASE+'/yj/login',{waitUntil:'load'}); await p.waitForTimeout(1400);
  await p.locator('a,button,span').filter({hasText:'忘记密码'}).first().click({force:true});
  await p.waitForTimeout(1800); await shot(p,'A5-forgot-password',false);
  console.log('FORGOT:',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(0,300));

  // 登录
  await p.goto(BASE+'/yj/login',{waitUntil:'load'}); await p.waitForTimeout(1200);
  await p.locator('input').nth(0).fill('huangzhenxuan');
  await p.locator('input[type=password]').fill('1qaz0plm');
  await p.locator('button').filter({hasText:'登'}).first().click();
  await p.waitForURL(/\/yj\/hall/,{timeout:40000}); await p.waitForTimeout(2000);

  // 删除考试 确认（取消）
  await p.goto(BASE+'/yj/publish',{waitUntil:'load'}); await p.waitForTimeout(3000);
  await p.locator('.ant-tabs-tab-btn').nth(1).click({force:true}); await p.waitForTimeout(2400);
  const del=p.locator('.ant-tabs-tabpane-active button').filter({hasText:/^删\s*除$/}).first();
  console.log('del count',await del.count());
  if(await del.count()){ await del.click({force:true}); await p.waitForTimeout(1700); await shot(p,'G7-publish-delete-confirm',false);
    console.log('DEL DLG:',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(-220));
    await p.locator('.ant-modal button').filter({hasText:/取\s*消/}).first().click({force:true}).catch(()=>{});
    await p.keyboard.press('Escape'); await p.waitForTimeout(600);}

  // 归档 确认（取消）
  await p.goto(BASE+'/yj/ai-bank',{waitUntil:'load'}); await p.waitForTimeout(3000);
  const ar=p.locator('tbody button').filter({hasText:'归档'}).first();
  if(await ar.count()){ await ar.click({force:true}); await p.waitForTimeout(1700); await shot(p,'E6-aibank-archive',false);
    console.log('ARCHIVE:',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(-200));
    await p.locator('.ant-modal button').filter({hasText:/取\s*消/}).first().click({force:true}).catch(()=>{});
    await p.keyboard.press('Escape'); await p.waitForTimeout(500);}
  await b.close(); console.log('final done');
})();
