const { chromium } = require('playwright');
const OUT='C:/Users/24243/Desktop/考试项目/output/e2e-shots';
const BASE='http://8.134.60.240';
async function boot(opts={}){
  const b=await chromium.launch({headless:true});
  const ctx=await b.newContext({viewport:{width:1512,height:980},...(opts.ctx||{})});
  const p=await ctx.newPage();
  await p.goto(BASE+'/yj/login',{waitUntil:'load',timeout:60000});
  await p.waitForTimeout(1300);
  await p.locator('input').nth(0).fill('huangzhenxuan');
  await p.locator('input[type=password]').fill('1qaz0plm');
  await p.locator('button').filter({hasText:'登'}).first().click();
  await p.waitForURL(/\/yj\/hall/,{timeout:60000});
  await p.waitForTimeout(2200);
  return {b,ctx,p};
}
async function shot(p,name,full=true){
  await p.screenshot({path:`${OUT}/${name}.png`,fullPage:full});
  console.log('shot',name);
}
async function go(p,route,wait=2600){
  await p.goto(BASE+'/yj/'+route,{waitUntil:'load',timeout:60000});
  await p.waitForTimeout(wait);
}
module.exports={boot,shot,go,OUT,BASE};
