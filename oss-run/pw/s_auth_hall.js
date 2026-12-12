const { chromium } = require('playwright');
const OUT='C:/Users/24243/Desktop/考试项目/output/e2e-shots';
const BASE='http://8.134.60.240';
(async()=>{
  const b=await chromium.launch({headless:true});
  const ctx=await b.newContext({viewport:{width:1512,height:980}});
  const p=await ctx.newPage();
  await p.goto(BASE+'/yj/login',{waitUntil:'load'});
  await p.waitForTimeout(1400);
  await p.screenshot({path:OUT+'/A1-login-empty.png'});

  // 错误密码校验
  await p.locator('input').nth(0).fill('huangzhenxuan');
  await p.locator('input[type=password]').fill('wrongpass123');
  await p.locator('button').filter({hasText:'登'}).first().click();
  await p.waitForTimeout(2500);
  await p.screenshot({path:OUT+'/A2-login-error.png'});
  console.log('ERRSTATE:',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(0,200));

  // 空提交校验
  await p.locator('input').nth(0).fill('');
  await p.locator('input[type=password]').fill('');
  await p.locator('button').filter({hasText:'登'}).first().click();
  await p.waitForTimeout(1500);
  await p.screenshot({path:OUT+'/A3-login-validate.png'});
  console.log('VALIDATE:',(await p.locator('body').innerText()).replace(/\s+/g,' ').slice(0,200));

  // 正确登录
  await p.locator('input').nth(0).fill('huangzhenxuan');
  await p.locator('input[type=password]').fill('1qaz0plm');
  await p.locator('button').filter({hasText:'登'}).first().click();
  await p.waitForURL(/\/yj\/hall/,{timeout:40000});
  await p.waitForTimeout(2500);
  await p.screenshot({path:OUT+'/A4-login-success-hall.png'});

  // 大厅筛选：待完成
  await p.locator('button, .ant-segmented-item, [role=tab]').filter({hasText:/^待完成/}).first().click().catch(e=>console.log('tab1 miss',e.message.slice(0,60)));
  await p.waitForTimeout(1500);
  await p.screenshot({path:OUT+'/B1-hall-filter-todo.png'});
  // 已完成
  await p.locator('button, .ant-segmented-item, [role=tab]').filter({hasText:/^已完成/}).first().click().catch(e=>console.log('tab2 miss',e.message.slice(0,60)));
  await p.waitForTimeout(1500);
  await p.screenshot({path:OUT+'/B2-hall-filter-done.png'});
  // 未解锁
  await p.locator('button, .ant-segmented-item, [role=tab]').filter({hasText:/^未解锁/}).first().click().catch(e=>console.log('tab3 miss',e.message.slice(0,60)));
  await p.waitForTimeout(1500);
  await p.screenshot({path:OUT+'/B3-hall-filter-locked.png'});
  // 回到全部
  await p.locator('button, .ant-segmented-item, [role=tab]').filter({hasText:/^全部/}).first().click().catch(()=>{});
  await p.waitForTimeout(1200);
  await b.close();
  console.log('done auth+hall');
})();
