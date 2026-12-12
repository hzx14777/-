const { chromium } = require('playwright');
const fs = require('fs');
const OUT = 'C:/Users/24243/Desktop/考试项目/output/e2e-shots';
const BASE = 'http://8.134.60.240';
const pages = [
  ['01','hall','考试大厅'],['02','wrong','错题本'],['03','admission','准入资格'],
  ['04','workbench','AI 命题工作台'],['05','ai-bank','AI 题库'],['06','doclib','文档库'],
  ['07','publish','考试发布'],['08','grading','阅卷中心'],['09','scores','成绩中心'],
  ['10','manage','考试管理'],['11','audit','审计与事件']
];
(async()=>{
  const b = await chromium.launch({headless:true});
  const ctx = await b.newContext({viewport:{width:1512,height:980},storageState:OUT+'/state.json'});
  const p = await ctx.newPage();
  for(const [no,route,label] of pages){
    try{
      await p.goto(BASE+'/yj/'+route,{waitUntil:'load',timeout:40000});
      await p.waitForTimeout(2600);
      const h = await p.evaluate(()=>document.body.scrollHeight);
      await p.screenshot({path:`${OUT}/${no}-${route}.png`,fullPage:true});
      const txt = (await p.locator('body').innerText()).replace(/\s+/g,' ').slice(0,300);
      console.log(`OK ${no} ${route} h=${h} :: ${txt}`);
    }catch(e){ console.log(`FAIL ${no} ${route} :: ${e.message.slice(0,120)}`); }
  }
  await b.close();
})();
