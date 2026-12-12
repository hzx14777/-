const { chromium } = require('playwright');
const B='http://localhost:5199/yj';
(async()=>{
  const b=await chromium.launch({headless:true});
  const ctx=await b.newContext({viewport:{width:1512,height:980}});
  const p=await ctx.newPage();
  const errs=[]; p.on('pageerror',e=>errs.push(e.message));
  await p.goto(B+'/login',{waitUntil:'load',timeout:60000});
  await p.waitForTimeout(1500);
  await p.locator('input').nth(0).fill('huangzhenxuan');
  await p.locator('input[type=password]').fill('1qaz0plm');
  await p.locator('button').filter({hasText:'登'}).first().click();
  await p.waitForURL(/\/hall/,{timeout:60000});
  await p.waitForTimeout(2500);
  const menus=await p.evaluate(()=>[...document.querySelectorAll('.ant-menu-item')].map(el=>el.innerText.trim()).filter(Boolean));
  console.log('MENU('+menus.length+'):',menus.join(' | '));
  console.log('含成绩中心?',menus.some(m=>m.includes('成绩中心')));
  await p.screenshot({path:'C:/Users/24243/Desktop/考试项目/output/_v1-menu.png'});

  await p.goto(B+'/scores',{waitUntil:'load',timeout:60000});
  await p.waitForTimeout(2500);
  const t=(await p.locator('body').innerText()).replace(/\s+/g,' ');
  console.log('VISIT /scores url=',p.url());
  console.log('BODY:',t.slice(0,200));
  await p.screenshot({path:'C:/Users/24243/Desktop/考试项目/output/_v2-scores404.png'});

  // 其他页面回归：统计看板 /manage 与 阅卷 /grading 仍可用
  for(const r of ['manage','grading','stats/e_1']){
    await p.goto(B+'/'+r,{waitUntil:'load',timeout:60000});
    await p.waitForTimeout(2200);
    const body=(await p.locator('body').innerText()).replace(/\s+/g,' ');
    console.log('OK /'+r+' len='+body.length+' :: '+body.slice(0,90));
  }
  console.log('pageerrors:',errs.length,errs.slice(0,3).join(' || '));
  await b.close();
})();
