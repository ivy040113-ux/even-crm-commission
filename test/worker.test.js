import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import {test} from "node:test";
import {unzipSync,strFromU8} from "fflate";
import worker from "../dist/server/index.js";

function sqlite() {
  const db=new DatabaseSync(":memory:");
  db.exec(readFileSync("drizzle/0000_commission.sql","utf8"));
  db.exec(readFileSync("drizzle/0001_live_previews.sql","utf8"));
  db.exec(readFileSync("drizzle/0002_staff_visibility.sql","utf8"));
  db.exec(readFileSync("drizzle/0003_order_commission_rule.sql","utf8"));
  db.exec(readFileSync("drizzle/0004_unified_commission_ledger.sql","utf8"));
  return {
    prepare(sql) {
      const query=db.prepare(sql);
      return {bind(...args){return {
        all(){return {results:query.all(...args)};},
        first(){return query.get(...args);},
        run(){return {meta:query.run(...args)};},
      };}};
    },
    async batch(commands) {
      db.exec("BEGIN");
      try {
        const results=commands.map(c=>c.run());
        db.exec("COMMIT");
        return results;
      } catch(e) {db.exec("ROLLBACK");throw e;}
    },
  };
}

const ms=(m,day=1)=>Date.UTC(2026,m-1,day,12);
const head=(id,m,paid,status="paid",other={})=>({_id:id,name:id,_updatedAt:ms(m),
  customer:{_id:"c"},financial_status_1:status,total_currency_fcy_1:{_id:"eur"},
  created_time:ms(m),paid_at:paid?ms(paid,5):null,discount_amount_fcy:15,discount_amount_usd:30,...other});
const example = {
  order:[head("first",7,null,"pending"),head("old",8,10),head("current",9,11),head("line",10,11),
    head("partial",10,11,"partial"),head("no-date",10,null),head("missing-price",10,11),head("missing-discount",10,11)],
  order_details:[],
  order_details_discount:[{_id:"known",presentment_money_amount:8,shop_money_amount:16}],
  sales_staff:[{_id:"s",sales_agent:"测试员工"}],
  currency:[{_id:"eur",iso_code:"EUR"}],
  customer:[{_id:"c",client_name:"测试客户"}],
  payment_invoice:[{_id:"p",pi_no:"样例",order:[{_id:"partial"}]}],
  commercial_invoice:[{_id:"ci",order:{_id:"current"}}],
  after_sales_order:[],credit_note:[],refund_details:[],
};
for (const r of example.order) example.order_details.push({_id:"l-"+r._id,order:{_id:r._id},sales_consultant:{_id:"s"},
  lineitem_sku:"S200M1XNAH",lineitem_quantity:2,lineitem_title:"测试商品",
  lineitem_price_fcy:r._id==="missing-price"?null:r._id==="line"?50:60,lineitem_price_usd:120,
  lookup_8e2853ef075:r._id==="line"?[{_id:"known"}]:r._id==="missing-discount"?[{_id:"missing"}]:[]});

function output(data) {return Response.json({code:0,data});}
function readValue(v) {return v && typeof v==="object"&&!Array.isArray(v)?v._id:v;}
async function dummyFetch(url,options) {
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(options.redirect,"manual");
  const endpoint=new URL(url);
  assert.equal(endpoint.hostname,"ae-openapi.feishu.cn");
  const body=JSON.parse(options.body);
  if (endpoint.pathname.endsWith("/appToken")) return output({accessToken:"test-only-token",expireTime:Date.now()+3600000});
  assert.equal(options.headers.Authorization,"test-only-token");
  const object=endpoint.pathname.split("/").at(-2);
  assert.ok(Object.hasOwn(example,object),object);
  let records=example[object].slice();
  if (body.filter) {
    if (object==="payment_invoice"&&body.filter.conditions.some(c=>c.operator!=="hasAnyOf")) {
      return Response.json({code:"k_ec_000015"});
    }
    const checks=body.filter.conditions.map(c=> {
      const path=JSON.parse(c.left.settings).fieldPath;
      const key=path[0].fieldApiName;
      const right=readValue(JSON.parse(c.right.settings).data);
      return row=>{
        let left=readValue(row[key]);
        if (path.length>1) {
          assert.equal(path[1].objectApiName,"customer");
          left=readValue(example.customer.find(store=>store._id===left)?.[path[1].fieldApiName]);
        }
        if (c.operator==="equals") return left===right;
        if (c.operator==="hasAnyOf") {
          assert.ok(Array.isArray(right)&&right.every(value=>value&&typeof value._id==="string"));
          return Array.isArray(left)&&left.some(value=>right.some(ref=>ref._id===readValue(value)));
        }
        if (c.operator==="greaterThan") return left>right;
        if (c.operator==="lessThan") return left<right;
        if (c.operator==="contains") {
          if (Array.isArray(left)) return left.some(v=>readValue(v)===right);
          return String(left??"").includes(right);
        }
        throw Error(c.operator);
      };
    });
    const tokens=body.filter.expression.match(/\d+|AND|OR|[()]/g);
    records=records.filter(row=>{
      let position=0;
      const term=()=>{
        const token=tokens[position++];
        if (token!=="(") return checks[Number(token)-1](row);
        const result=or();
        assert.equal(tokens[position++],")");
        return result;
      };
      const and=()=>{
        let value=term();
        while (tokens[position]==="AND") {position++;const next=term();value=value&&next;}
        return value;
      };
      const or=()=>{
        let value=and();
        while (tokens[position]==="OR") {position++;const next=and();value=value||next;}
        return value;
      };
      return or();
    });
  }
  if (body.order_by) records.sort((a,b)=>{
    for (const column of body.order_by) {
      const x=a[column.field],y=b[column.field];
      if (x!==y) return (x<y?-1:1)*(column.direction==="asc"?1:-1);
    }
    return 0;
  });
  return output({items:records.slice(body.offset,body.offset+body.page_size).map(r=>
    Object.fromEntries(body.select.filter(k=>Object.hasOwn(r,k)).map(k=>[k,r[k]]))),total:records.length});
}

test("private Worker computes and exports monthly commissions without a batch",async()=>{
  const oldFetch=globalThis.fetch;
  const oldTimeout=AbortSignal.timeout;
  globalThis.fetch=dummyFetch;
  AbortSignal.timeout=undefined;
  try {
    const env={DB:sqlite(),CRM_CLIENT_ID:"only-test-id",CRM_CLIENT_SECRET:"only-test-secret"};
    const origin="https://unit.invalid";
    const fetchSite=(path,body,identity=true)=>worker.fetch(new Request(origin+path,{
      method:body?"POST":"GET",body:body?JSON.stringify(body):undefined,
      headers:identity?{"oai-authenticated-user-id":"owner","oai-authenticated-user-email":"owner@example.invalid"}:{},
    }),env);
    const get=async (path,body)=>{
      const res=await fetchSite(path,body);
      const result=await res.json();
      assert.equal(res.status,200,JSON.stringify(result));
      return result;
    };
    assert.equal((await fetchSite("/api/finance/orders?period=2026-11",null,false)).status,401);
    const readiness=await fetchSite("/healthz");
    assert.equal(readiness.status,200);
    assert.deepEqual(Object.keys(await readiness.json()).sort(),["crm","database","has_current_orders","has_staff","ready"]);
    const home=await (await fetchSite("/")).text();
    assert.match(home, /<h1 id="pageTitle">总览<\/h1>/);
    assert.doesNotMatch(home, /应计不等于可支付|支付前须确认|从应计到付款/);
    const staff=await get("/api/finance/meta");
    assert.equal(staff.staff.length,0);
    assert.ok((await get("/api/finance/rules/staff")).directory.some(person=>person.staff_id==="s"));
    await get("/api/finance/rules/staff",{staff_id:"s",staff_name:"测试员工",effective_from:"2020-01-01",
      starter_rate:.10,reorder_rate:.10,signing_fee:0,signing_fee_currency:"EUR",settlement_currency:"EUR"});
    const detail=await get("/api/finance/orders/current");
    assert.equal(detail.lines[0].gross_order_currency,120);
    assert.equal(detail.lines[0].discount_order_currency,15);
    assert.equal(detail.commissions[0].commission_usd,10.5);
    assert.equal(detail.commissions[0].eligible,1);
    assert.equal((await get("/api/finance/orders/partial")).commissions[0].eligible,0);
    assert.equal((await get("/api/finance/orders/no-date")).commissions[0].payment_status,"review");
    for (const id of ["missing-price","missing-discount"]) {
      assert.equal((await get("/api/finance/orders/"+id)).commissions[0].eligible,0);
    }
    const orderPath="/api/finance/orders?period=2026-11&paid_month=2026-11";
    assert.equal((await get(orderPath)).pages,null);
    for (let step=0;step<8;step++) {
      await get("/api/finance/preview/advance",{period:"2026-11",orders:{paid_month:"2026-11"}});
      if ((await get(orderPath)).phase==="ready") break;
    }
    assert.ok((await get(orderPath)).items.length>0);
    assert.deepEqual((await get("/api/finance/exceptions?period=2026-10")).items,[]);
    assert.equal((await get("/api/finance/payments")).items.length,1);
    assert.equal((await get("/api/finance/after-sales")).items.length,0);
    assert.ok((await get("/api/finance/audit")).items.length);
    const route="/api/finance/settlements?period=2026-11";
    for (let i=0;i<50;i++) {
      const step=await get("/api/finance/preview/advance",{period:"2026-11"});
      assert.equal(step.phase?.error||null,null);
      if ((await get(route)).preview.phase==="ready") break;
    }
    const {items:[result],preview}=await get(route);
    assert.equal(preview.phase,"ready");
    assert.equal(result.payable_amount,19.7);
    const statement=await get("/api/finance/preview/orders?period=2026-11&staff_id=s&currency=EUR");
    assert.deepEqual(statement.items.map(x=>x.order_id).sort(),["current","line"]);
    const exported=await fetchSite("/api/finance/settlements/export?period=2026-11");
    assert.equal(exported.status,200);
    const zip=unzipSync(new Uint8Array(await exported.arrayBuffer()));
    assert.match(strFromU8(zip["xl/workbook.xml"]),/销售汇总.*订单明细.*商品明细.*汇率与口径/);
    assert.match(strFromU8(zip["xl/worksheets/sheet3.xml"]),/>105</);
    assert.doesNotMatch(strFromU8(zip["xl/worksheets/sheet1.xml"]),/支付编号|已确认/);
    for (const old of ["/api/finance/settlements/generate","/api/finance/settlements/step","/api/finance/preview/confirm","/api/finance/settlements/8/action"]) {
      assert.equal((await fetchSite(old,{period:"2026-11",action:"pay",payment_ref:"test"})).status,410);
    }
    assert.equal(env.DB.prepare("SELECT count(*) AS n FROM batch").bind().first().n,0);
  } finally {globalThis.fetch=oldFetch;AbortSignal.timeout=oldTimeout;}
});

test("CRM redirects are refused without forwarding credentials",async()=>{
  const oldFetch=globalThis.fetch;
  const calls=[];
  globalThis.fetch=async (url, options)=>{
    calls.push(url);
    assert.equal(options.redirect,"manual");
    return new Response(null,{status:307,headers:{Location:"https://untrusted.example/"}});
  };
  try {
    const env={DB:sqlite(),CRM_CLIENT_ID:"only-test-id",CRM_CLIENT_SECRET:"only-test-secret"};
    const response=await worker.fetch(new Request("https://unit.invalid/healthz"),env);
    assert.equal(response.status,502);
    assert.match((await response.json()).error,/意外的跳转/);
    assert.ok(calls.length>0);
    assert.ok(calls.every(url=>new URL(url).hostname==="ae-openapi.feishu.cn"));
  } finally {globalThis.fetch=oldFetch;}
});

test("automatic preview produces independent history, scoped issues, and immutable confirmed detail",async()=>{
  const originalFetch=globalThis.fetch, realNow=Date.now;
  let now=ms(11,27), requests=0;
  Date.now=()=>now;
  const baseline=structuredClone(example);
  globalThis.fetch=(...args)=>{requests++;return dummyFetch(...args);};
  try {
    example.sales_staff.push({_id:"x",sales_agent:"另一个样例"});
    example.currency.push({_id:"usd",iso_code:"USD"});
    example.order.push(head("usd-current",10,11,"paid",{total_currency_fcy_1:{_id:"usd"},discount_amount_usd:30}));
    example.order_details.push({_id:"l-usd",order:{_id:"usd-current"},sales_consultant:{_id:"x"},lineitem_sku:"S200M1XNAH",
      lineitem_quantity:2,lineitem_price_usd:120,lineitem_price_fcy:120});
    const DB=sqlite();
    const env={DB,CRM_CLIENT_ID:"only-test-id",CRM_CLIENT_SECRET:"only-test-secret"};
    const req=(path,body,identity=true)=>worker.fetch(new Request("https://unit.invalid"+path,{
      method:body?"POST":"GET",body:body?JSON.stringify(body):undefined,
      headers:identity?{"oai-authenticated-user-id":"owner"}:{},
    }),env);
    const call=async(path,body)=>{
      const response=await req(path,body);
      const item=await response.json();
      assert.equal(response.status,200,JSON.stringify(item));
      return item;
    };
    const route="/api/finance/settlements?period=2026-11";
    const overview="/api/finance/overview?period=2026-11";
    const exception="/api/finance/exceptions?period=2026-11";
    const tick=()=>call("/api/finance/preview/advance",{period:"2026-11",unassigned:true});
    const drive=async()=>{
      for (let i=0;i<90;i++) {
        const step=await tick();
        assert.equal(step.phase?.error||null,null,JSON.stringify(step));
        if (!step.again) return;
      }
      assert.fail("advance did not end");
    };
    const staff=staff_id=>({staff_id,staff_name:staff_id,effective_from:"2020-01-01",starter_rate:.1,reorder_rate:.1,
      signing_fee:0,signing_fee_currency:"EUR",settlement_currency:"EUR"});
    await call("/api/finance/rules/staff",staff("s"));
    await call("/api/finance/rules/staff",staff("x"));
    const before=requests;
    const cold=await call(overview);
    assert.equal(cold.trend.length,12);
    assert.equal(cold.trend[0].period,"2025-12");
    assert.equal(cold.trend[0].known,false);
    assert.equal(requests,before,"cold view should not read full CRM before responding");
    const home=await req("/");
    assert.doesNotMatch(await home.text(),/生成 \/ 重建草稿/);
    await drive();
    const month=await call(route);
    const app=await call(overview);
    assert.equal(month.preview.phase,"ready");
    assert.equal(month.items.find(x=>x.staff_id==="s").payable_amount,19.7);
    assert.equal(month.items.find(x=>x.staff_id==="x").payable_amount,null);
    assert.deepEqual(month.items.find(x=>x.staff_id==="x").missing_fx,["EUR","USD"]);
    assert.deepEqual(app.trend.find(x=>x.period==="2026-11").amounts,{EUR:19.7,USD:21});
    assert.equal(app.trend.find(x=>x.period==="2026-10").amounts.EUR,10.5);
    assert.equal(app.trend[0].known,true);
    assert.deepEqual(app.trend[0].amounts,{});
    assert.equal(DB.prepare("SELECT count(*) AS n FROM batch").bind().first().n,0);
    const issues=await call(exception);
    assert.equal(issues.categories.length,4);
    assert.ok(issues.items.some(x=>x.order_id==="no-date"&&x.paid_month===null));
    assert.ok(issues.items.some(x=>x.order_id==="missing-price"&&x.issues.some(e=>e.group==="order")));
    assert.ok(!issues.items.some(x=>x.order_id==="partial"));
    assert.equal((await call(exception+"&type=rules")).items.length,1);
    assert.ok(issues.total>=3);
    assert.equal((await call("/api/finance/preview/orders?period=2026-11&staff_id=s&currency=EUR")).total,2);
    const after=requests;
    await call(overview);
    await call(route);
    assert.equal(requests,after,"warm views should serve completed results without another CRM request");

    const moved=example.order.find(r=>r._id==="current");
    moved.paid_at=ms(10,5);
    moved._updatedAt=now+200;
    example.order_details_discount[0]._updatedAt=now+200;
    example.order_details_discount[0].presentment_money_amount=18;
    now+=62000;
    const denied=await req("/api/finance/preview/confirm",{period:"2026-11",staff_id:"s",version:month.preview.version});
    assert.equal(denied.status,410);
    await drive();
    const changed=await call(overview);
    assert.equal(changed.trend.find(x=>x.period==="2026-10").amounts.EUR,21);
    assert.equal(changed.trend.find(x=>x.period==="2026-11").amounts.EUR,8.2);
    const result=(await call(route)).items.find(row=>row.staff_id==="s");
    const stored=DB.prepare("SELECT data FROM preview_item WHERE period='2026-11' AND order_id='line' AND staff_id='s'").bind().first();
    DB.prepare("INSERT INTO job(id,period,status,ids,actor,created_at,config) VALUES('past','2026-11','completed','[]','owner',?,'{}')").bind(now).run();
    DB.prepare("INSERT INTO job_item(job_id,order_id,staff_id,eligible,data) VALUES('past','line','s',1,?)").bind(stored.data).run();
    const archived=DB.prepare("INSERT INTO batch(period,staff_id,status,job_id,currency,data) VALUES('2026-11','s','locked','past','EUR',?)")
      .bind(JSON.stringify(result)).run().meta.lastInsertRowid;
    const batch="/api/finance/settlements/"+archived;
    assert.equal((await call(batch)).batch.payable_amount,8.2);
    assert.equal(DB.prepare("SELECT count(*) AS n FROM batch WHERE period='2026-10'").bind().first().n,0);
    assert.equal((await req(batch+"/action",{action:"pay",payment_ref:"test"})).status,410);
    await call("/api/finance/rules/staff",{...staff("s"),reorder_rate:.2});
    example.order_details.find(x=>x._id==="l-line").lineitem_price_fcy=70;
    example.order_details.find(x=>x._id==="l-line")._updatedAt=now+150;
    now+=62000;
    await drive();
    assert.equal((await call(overview)).trend.find(x=>x.period==="2026-11").amounts.EUR,12.2);
    const saved=await call(batch);
    assert.equal(saved.batch.payable_amount,8.2);
    assert.equal(saved.batch.status,"locked");
    assert.equal(saved.lines[0].amount,8.2);
    assert.equal(saved.lines[0].commission_rule.reorder_rate,.1);
    assert.equal((await call(route)).items.find(row=>row.staff_id==="s").payable_amount,12.2);
    await call("/api/finance/refunds/manual",{order_id:"old",event_month:"2026-10",staff_id:"s",amount:25,reason:"测试退款调整"});
    await drive();
    const october=(await call("/api/finance/settlements?period=2026-10")).items.find(row=>row.staff_id==="s");
    const november=(await call(route)).items.find(row=>row.staff_id==="s");
    assert.deepEqual([october.payable_amount,october.adjustment_amount,october.pending_offset],[0,-21,4]);
    assert.deepEqual([november.payable_amount,november.adjustment_amount,november.pending_offset],[8.2,-4,0]);
    const original=DB.prepare("SELECT data FROM preview_item WHERE period='2026-10' AND order_id='old' AND staff_id='s'").bind().first();
    DB.prepare("INSERT INTO job(id,period,status,ids,actor,created_at,config) VALUES('paid-legacy','2026-10','completed','[]','owner',?,'{}')")
      .bind(ms(10,28)).run();
    DB.prepare("INSERT INTO job_item(job_id,order_id,staff_id,eligible,data) VALUES('paid-legacy','old','s',1,?)")
      .bind(original.data).run();
    DB.prepare("INSERT INTO batch(period,staff_id,status,job_id,currency,data) VALUES('2026-10','s','paid','paid-legacy','EUR',?)")
      .bind(JSON.stringify({...october,locked_at:ms(10,28)})).run();
    example.credit_note.push({_id:"late-credit",status:"active",_createdAt:ms(11,13),_updatedAt:now+150});
    example.refund_details.push({_id:"late-refund",order_no:{_id:"old"},lookup_1e244ada11f:{_id:"late-credit"},
      sku:"S200M1XNAH",qty:1,_createdAt:ms(11,13),_updatedAt:now+150});
    now+=62000;
    await drive();
    const octAfterRefund=(await call("/api/finance/settlements?period=2026-10")).items.find(row=>row.staff_id==="s");
    const novAfterRefund=(await call(route)).items.find(row=>row.staff_id==="s");
    assert.equal(octAfterRefund.original_amount,21);
    assert.equal(novAfterRefund.payable_amount,2.95);
    assert.deepEqual(novAfterRefund.adjustments.map(a=>a.applied).sort((a,b)=>a-b),[4,5.25]);
  } finally {
    Object.assign(example,baseline);
    Date.now=realNow;
    globalThis.fetch=originalFetch;
  }
});

test("staff edits keep old orders on their original rules and record the change",async()=>{
  const savedFetch=globalThis.fetch, realNow=Date.now, baseline=structuredClone(example);
  let now=ms(11,27);
  Date.now=()=>now;
  globalThis.fetch=dummyFetch;
  const env={DB:sqlite(),CRM_CLIENT_ID:"only-test-id",CRM_CLIENT_SECRET:"only-test-secret",CRM_NAMESPACE:"visibility_test"};
  const req=(path,body)=>worker.fetch(new Request("https://unit.invalid"+path,{method:body?"POST":"GET",body:body?JSON.stringify(body):undefined,
    headers:{"oai-authenticated-user-id":"owner"}}),env);
  const call=async(path,body)=>{
    const response=await req(path,body),data=await response.json();
    assert.equal(response.status,200,JSON.stringify(data));
    return data;
  };
  const staff=(staff_id,reorder_rate=.1)=>({staff_id,starter_rate:.08,reorder_rate,signing_fee:150,
    signing_fee_currency:"EUR",settlement_currency:"EUR"});
  const orders="/api/finance/orders?period=2026-11";
  const tick=orders=>call("/api/finance/preview/advance",{period:"2026-11",orders});
  const drive=async orders=>{
    for (let step=0;step<100;step++) {
      const result=await tick(orders);
      assert.equal(result.phase?.error??null,null,JSON.stringify(result));
      if (!result.again) return;
    }
    assert.fail("preview did not finish");
  };
  try {
    example.sales_staff.push({_id:"seed",sales_agent:"New salesperson"},{_id:"preset-alex",sales_agent:"Kecha, Álex"});
    for (let i=1;i<=16;i++) {
      const id="case-"+String(i).padStart(2,"0");
      example.order.push(head(id,11,11,i===1?"partial":"paid",{created_time:ms(11,i),total_fcy:240}));
      example.order_details.push({_id:"l-"+id,order:{_id:id},sales_consultant:{_id:i<=13?"s":"seed"},
        lineitem_sku:"S200M1XNAH",lineitem_quantity:1,lineitem_price_fcy:120});
    }
    example.order_details.push({_id:"l-seed-shared",order:{_id:"case-01"},sales_consultant:{_id:"seed"},
      lineitem_sku:"S200P1XXAH",lineitem_quantity:1,lineitem_price_fcy:40});
    example.payment_invoice.push({_id:"share-pi",pi_no:"PI-123",order:[{_id:"case-15"},{_id:"case-01"}],status:"option_b5a984e0a86"});
    example.commercial_invoice.push({_id:"share-ci",ci_no:"CI-123",order:{_id:"case-01"}});

    const path="/api/finance/rules/staff";
    assert.equal((await call(path)).items.find(r=>r.staff_name==="Alex Kecha").configured,false);
    assert.equal((await call(orders)).total,0);
    await call(path,staff("s"));
    assert.deepEqual((await call("/api/finance/meta")).staff.map(r=>r.staff_id),["s"]);
    assert.equal((await call(orders)).pages,null);
    await drive({});
    const activeAlex=(await call(path)).items.find(r=>r.staff_id==="preset-alex");
    assert.equal(activeAlex.configured,true);
    assert.equal(activeAlex.signing_fee,150);
    assert.equal(activeAlex.reorder_rate,.08);
    const roster=await call("/healthz?check=staff");
    assert.ok(roster.staff.some(r=>r.name==="Alex Kecha"&&r.crm==="matched"&&r.configured));
    const p1=await call(orders),p2=await call(orders+"&page=2");
    assert.deepEqual([p1.total,p1.pages,p1.items.length,p2.items.length],[13,2,12,1]);
    const shared=p2.items[0];
    assert.equal(shared.order_id,"case-01");
    assert.deepEqual(shared.commissions.map(c=>c.staff_id),["s"]);
    assert.equal(shared.commissions[0].payment_status,"partial");
    assert.equal(shared.commissions[0].eligible,0);
    const detail=await call("/api/finance/orders/case-01?invoices=0");
    assert.deepEqual(detail.lines.map(l=>l.consultant_id),["s"]);
    assert.equal(detail.order.total_fcy,null);
    assert.equal(detail.payment_invoices.length,0);
    const invoices=await call("/api/finance/orders/case-01/invoices");
    assert.deepEqual(invoices.payment_invoices.map(r=>[r.pi_no,r.payment_status,r.order_id]),[["PI-123","paid","case-01"]]);
    assert.equal(invoices.commercial_invoices[0].ci_no,"CI-123");
    assert.deepEqual(invoices.unavailable,[]);
    const noPI=await call("/api/finance/orders/case-02/invoices");
    assert.deepEqual([noPI.payment_invoices,noPI.unavailable],[[],[]]);
    globalThis.fetch=(url,opts)=>new URL(url).pathname.includes("/payment_invoice/")
      ?Promise.resolve(Response.json({code:"k_ec_000015"})):dummyFetch(url,opts);
    now+=46000;
    const piError=await call("/api/finance/orders/case-01/invoices");
    assert.deepEqual(piError.unavailable,["PI"]);
    assert.equal(piError.commercial_invoices[0].ci_no,"CI-123");
    globalThis.fetch=dummyFetch;
    assert.equal((await req("/api/finance/orders/case-14/invoices")).status,404);
    assert.equal((await call(orders+"&staff_id=seed")).total,0);
    const baseSummary=await call("/api/finance/overview?period=2026-11");

    await call(path,staff("seed",.2));
    assert.equal((await call(orders)).total,16);
    assert.equal((await call(orders+"&staff_id=seed")).total,4);
    assert.deepEqual((await call("/api/finance/orders/case-01?invoices=0")).commissions.map(c=>c.staff_id).sort(),["s","seed"]);
    assert.equal((await call("/api/finance/overview?period=2026-11")).preview.phase,"work");
    await drive({});
    const summary=await call("/api/finance/overview?period=2026-11");
    const settlements=await call("/api/finance/settlements?period=2026-11");
    assert.deepEqual(summary.batches,settlements.items);
    assert.ok(!baseSummary.batches.some(r=>r.staff_id==="seed"));
    assert.ok(summary.batches.some(r=>r.staff_id==="seed"));
    const beforeEdit=settlements.items.find(r=>r.staff_id==="seed").payable_amount;
    const [{rev:beforeRev}]=env.DB.prepare("SELECT max(id) AS rev FROM audit").bind().all().results;
    const edited=await call(path,staff("seed",.3));
    assert.ok(edited.revision>beforeRev);
    assert.equal((await call(path)).items.find(r=>r.staff_id==="seed").reorder_rate,.3);
    assert.equal((await call(orders+"&staff_id=seed")).total,4);
    assert.equal((await call("/api/finance/orders/case-01?invoices=0")).commissions.find(c=>c.staff_id==="seed").rate,.2);
    assert.equal((await call("/api/finance/orders/case-14?invoices=0")).commissions[0].rate,.2);
    await drive({});
    const afterEdit=(await call("/api/finance/settlements?period=2026-11")).items.find(r=>r.staff_id==="seed").payable_amount;
    assert.equal(beforeEdit,63);
    assert.equal(afterEdit,63);
    assert.equal((await call(path,staff("seed",.3))).revision,edited.revision);
    assert.equal((await call(path)).items.filter(r=>r.staff_id==="seed").length,1);
    const history=await call(path+"/history?staff_id=seed");
    assert.deepEqual(history.items.map(x=>[x.before?.reorder_rate??null,x.after.reorder_rate,x.actor]),
      [[.2,.3,"owner"],[null,.2,"owner"]]);
    const changedAt=history.items[0].created_at;
    for (const [id,date,rate] of [["late-payment",changedAt-1,.2],["new-rule",changedAt,.3]]) {
      example.order.push(head(id,11,11,"paid",{created_time:date,paid_at:changedAt+1000,_updatedAt:changedAt+1000}));
      example.order_details.push({_id:"l-"+id,order:{_id:id},sales_consultant:{_id:"seed"},
        lineitem_sku:"S200M1XNAH",lineitem_quantity:1,lineitem_price_fcy:120});
      const commission=(await call(`/api/finance/orders/${id}?invoices=0`)).commissions[0];
      assert.equal(commission.rate,rate);
      const snap=env.DB.prepare("SELECT version_id,data FROM order_commission_rule WHERE order_id=? AND staff_id='seed'").bind(id).first();
      assert.equal(snap.version_id,commission.commission_rule.version_id);
      assert.equal(JSON.parse(snap.data).reorder_rate,rate);
    }
    now+=62000;
    await drive({});
    const withNewOrders=(await call("/api/finance/settlements?period=2026-11")).items.find(r=>r.staff_id==="seed");
    assert.equal(withNewOrders.payable_amount,115.5);

    await drive({q:"case-01"});
    const searched=await call("/api/finance/orders?period=2026-09&q=case-01");
    assert.equal(searched.total,1);
    assert.equal(searched.items[0].order_id,"case-01");
  } finally {
    Object.assign(example,baseline);
    Date.now=realNow;
    globalThis.fetch=savedFetch;
  }
});

test("verified CRM accounts activate staff rules on an already initialized site",async()=>{
  const savedFetch=globalThis.fetch, baseline=structuredClone(example);
  globalThis.fetch=dummyFetch;
  const DB=sqlite();
  DB.prepare("INSERT INTO preview_control(id,value) VALUES('staff-presets-immediate','true')").bind().run();
  const env={DB,CRM_CLIENT_ID:"only-test-id",CRM_CLIENT_SECRET:"only-test-secret",CRM_NAMESPACE:"staff_alias_test"};
  const call=async(path,body)=>{
    const res=await worker.fetch(new Request("https://unit.invalid"+path,{
      method:body?"POST":"GET",body:body?JSON.stringify(body):undefined,headers:{"oai-authenticated-user-id":"owner"},
    }),env);
    const result=await res.json();
    assert.equal(res.status,200,JSON.stringify(result));
    return result;
  };
  try {
    example.sales_staff.push({_id:"real-eraz-id",sales_agent:"user417928"},{_id:"other-id",sales_agent:"user4179280"});
    example.sales_staff.push(
      {_id:"1856505376515127",sales_agent:"P. Palak",status:"inactive"},
      {_id:"other-nathan",sales_agent:"Nathan Mooij"},{_id:"other-palak",sales_agent:"Paweł Palak"},
    );
    example.order_details.find(r=>r._id==="l-current").sales_consultant={_id:"real-eraz-id"};
    example.order_details.find(r=>r._id==="l-old").sales_consultant={_id:"1856505376513255"};
    const advance=()=>call("/api/finance/preview/advance",{period:"2026-11"});
    await advance();
    const meta=await call("/api/finance/meta");
    assert.deepEqual(meta.staff,[
      {staff_id:"real-eraz-id",name:"Eraz A"},
      {staff_id:"1856505376513255",name:"Nathan Mooij"},
      {staff_id:"1856505376515127",name:"Paweł Palak"},
    ]);
    const order=await call("/api/finance/orders/current?invoices=0");
    assert.deepEqual(order.commissions.map(c=>[c.staff_name,c.rate,c.signing_fee,c.settlement_currency]),[["Eraz A",.05,0,"USD"]]);
    const rules=await call("/api/finance/rules/staff");
    const eraz=rules.items.find(r=>r.staff_id==="real-eraz-id");
    assert.equal(eraz.starter_rate,.05);
    assert.equal(eraz.crm_staff_name,"user417928");
    assert.equal(eraz.configured,true);
    for (const id of ["1856505376513255","1856505376515127"]) {
      const rule=rules.items.find(r=>r.staff_id===id);
      assert.deepEqual([rule.configured,rule.starter_rate,rule.reorder_rate,rule.signing_fee,rule.settlement_currency],
        [true,.08,.08,150,"EUR"]);
    }
    const nathan=(await call("/api/finance/orders/old?invoices=0")).commissions[0];
    assert.equal(nathan.staff_name,"Nathan Mooij");
    assert.equal(nathan.rate,.08);
    await advance();
    assert.equal((await call("/api/finance/meta")).revision,meta.revision);
  } finally {
    Object.assign(example,baseline);
    globalThis.fetch=savedFetch;
  }
});

test("starter kit checks apply to OP first orders and hold only unresolved kit differences",async()=>{
  const previousFetch=globalThis.fetch, previousNow=Date.now, baseline=structuredClone(example);
  let now=ms(11,30);
  Date.now=()=>now;
  globalThis.fetch=dummyFetch;
  const DB=sqlite(),env={DB,CRM_CLIENT_ID:"only-test-id",CRM_CLIENT_SECRET:"only-test-secret",CRM_NAMESPACE:"kit_policy_test"};
  const call=async(path,body,status=200)=>{
    const response=await worker.fetch(new Request("https://unit.invalid"+path,{
      method:body?"POST":"GET",body:body?JSON.stringify(body):undefined,headers:{"oai-authenticated-user-id":"owner"},
    }),env);
    const data=await response.json();
    assert.equal(response.status,status,JSON.stringify(data));
    return data;
  };
  const orderRoute=id=>"/api/finance/orders/"+id;
  const order=id=>call(orderRoute(id)+"?invoices=0").then(value=>value.commissions[0]);
  const op="option_5d714f6578e", ce="option_d714f6578e5";
  const fixed=Object.fromEntries(["S200M1XNAH","S200M1XNAZ","S200M1XNBH","S200M1XNBL","S200P1XXAH","S200P1XXAZ",
    "S200P1XXBH","S200P1XXBL","B210M1AXXX","B210M1DXXX","30510088","30510054"].map(sku=>[sku,1]));
  const small={...fixed,B210K1OXXX:2,"30510131":1,"99990006":6};
  function add(id,channel,skus,customer=id,day=1) {
    example.order.push(head(id,10,11,"paid",{customer:{_id:customer},customer_type:channel,created_time:ms(10,day),
      discount_amount_fcy:0}));
    example.order_details.push(...Object.entries(skus).map(([sku,qty])=>({_id:id+"-"+sku,
      order:{_id:id},lineitem_sku:sku,sales_consultant:{_id:"s"},lineitem_quantity:String(qty),
      lineitem_price_fcy:20,lineitem_price_usd:20})));
  }
  try {
    add("standard-plus-addon",op,{...small,"30510091":1});
    add("standard-large",op,{...small,"30510131":0,"30510134":1,"99990006":11,"99990003":1});
    add("ce-first",ce,{S200M1XNAH:2});
    add("op-differences",op,{...small,B210M1AXXX:0,B210M19XXX:1,"99990006":2});
    add("op-repeat",op,{S200M1XNAH:1,S200H1XXXX:1},"op-differences",2);
    add("op-no-kit-markers",op,{S200M1XNAH:1});
    add("unknown-channel",undefined,small);
    add("duplicate-kit-sku",op,{...small,S200M1XNAH:2});
    await call("/api/finance/rules/staff",{staff_id:"s",starter_rate:.08,reorder_rate:.10,signing_fee:0,
      signing_fee_currency:"EUR",settlement_currency:"EUR"});
    for (const [id,type] of [["standard-plus-addon","4+6"],["standard-large","4+11+1"],["ce-first",""],["op-repeat",""]]) {
      const row=await order(id);
      assert.equal(row.kit_type,type,id);
      assert.equal(row.eligible,1,id);
    }
    const wrong=await order("op-differences");
    assert.equal((await order("op-repeat")).net_base_usd,40);
    assert.equal(wrong.eligible,0);
    assert.deepEqual(wrong.kit_check.differences,[{sku:"99990006",expected:6,actual:2},{sku:"B210M1AXXX",expected:1,actual:0}]);
    assert.equal((await order("op-no-kit-markers")).kit_check.reason,"no_kit_signals");
    assert.equal((await order("unknown-channel")).kit_check.reason,"missing_channel");
    assert.deepEqual((await order("duplicate-kit-sku")).kit_check.differences,[{sku:"S200M1XNAH",expected:1,actual:2}]);
    const drive=async()=>{
      for (let i=0;i<80;i++) {
        const result=await call("/api/finance/preview/advance",{period:"2026-11"});
        assert.equal(result.phase?.error||null,null);
        if (!result.again) return;
      }
      assert.fail("preview did not reach ready");
    };
    await drive();
    const route="/api/finance/settlements?period=2026-11";
    const before=await call(route);
    assert.equal(before.preview.phase,"ready");
    DB.prepare("DELETE FROM preview_control WHERE id='starter_kit_policy'").bind().run();
    const stale=await call(route);
    assert.equal(stale.preview.phase,"work");
    await call("/api/finance/settlements/export?period=2026-11",null,409);
    await drive();
    const updated=await call(route);
    assert.ok(updated.preview.version>before.preview.version);
    const exceptions=await call("/api/finance/exceptions?period=2026-11");
    assert.ok(exceptions.items.some(x=>x.order_id==="op-differences"&&x.issues.some(e=>e.code==="kit_review")));
    assert.ok(exceptions.items.some(x=>x.order_id==="unknown-channel"&&x.issues.some(e=>e.code==="kit_scope_review")));
    assert.ok(!exceptions.items.some(x=>x.order_id==="ce-first"||x.order_id==="standard-plus-addon"));

    DB.prepare("DELETE FROM preview_control WHERE id='sku_catalog:S200H1XXXX'").bind().run();
    DB.prepare("UPDATE preview_order SET issues=? WHERE order_id='op-repeat'").bind(JSON.stringify([
      {code:"unknown_sku",message:"未归类 SKU：S200H1XXXX",group:"order",blocking:true},
    ])).run();
    DB.prepare("UPDATE preview_item SET eligible=0 WHERE order_id='op-repeat'").bind().run();
    await drive();
    const chain=DB.prepare("SELECT issues FROM preview_order WHERE order_id='op-repeat'").bind().first();
    assert.deepEqual(JSON.parse(chain.issues),[]);
    assert.equal(DB.prepare("SELECT eligible FROM preview_item WHERE order_id='op-repeat'").bind().first().eligible,1);

    const reviewPath=orderRoute("op-differences")+"/review";
    const review={code:"kit_review",action:"resolve",note:"核对后批准例外"};
    await call(reviewPath,{...review,resolution:"4+6"},400);
    await call(reviewPath,{...review,resolution:"special"});
    const approved=await order("op-differences");
    assert.equal(approved.kit_type,"特殊首包");
    assert.equal(approved.eligible,1);
    assert.equal(approved.commission_usd,wrong.commission_usd);
    const priorLine=example.order_details.find(row=>row._id==="op-differences-99990006");
    priorLine.lineitem_quantity="3";
    priorLine._updatedAt=now+150;
    example.customer.push({_id:"ce-first",_updatedAt:now+150});
    example.order.find(row=>row._id==="ce-first").customer_type=op;
    now+=62000;
    assert.equal((await order("op-differences")).eligible,0);
    await drive();
    const refreshed=await call("/api/finance/exceptions?period=2026-11");
    assert.ok(refreshed.items.some(x=>x.order_id==="ce-first"&&x.issues.some(e=>e.code==="kit_scope_review")));
  } finally {
    Object.assign(example,baseline);
    Date.now=previousNow;
    globalThis.fetch=previousFetch;
  }
});

test("CI accrual uses shipped amounts and order-line sales with a unified ledger",async()=>{
  const originalFetch=globalThis.fetch, baseline=structuredClone(example);
  globalThis.fetch=dummyFetch;
  const DB=sqlite(), env={DB,CRM_CLIENT_ID:"only-test-id",CRM_CLIENT_SECRET:"only-test-secret",CRM_NAMESPACE:"ci_accrual_test"};
  const call=async(path,body)=>{
    const response=await worker.fetch(new Request("https://unit.invalid"+path,{
      method:body?"POST":"GET",body:body?JSON.stringify(body):undefined,headers:{"oai-authenticated-user-id":"owner"},
    }),env);
    const data=await response.json();
    assert.equal(response.status,200,JSON.stringify(data));
    return data;
  };
  try {
    example.sales_staff.push({_id:"owner",sales_agent:"门店销售"},{_id:"unconfigured",sales_agent:"未配置销售"});
    example.customer.push({_id:"ci-store",client_name:"发货门店",sales_consultant:{_id:"owner"}},
      {_id:"hidden-store",client_name:"其他门店",sales_consultant:{_id:"unconfigured"}});
    example.order.find(row=>row._id==="first").customer_type="option_d714f6578e5";
    example.order_details.push({_id:"case-item",order:{_id:"first"},sales_consultant:{_id:"s"},lineitem_sku:"S200C1XXAH",lineitem_quantity:1,lineitem_title:"眼镜盒"});
    example.order_details.push({_id:"l-unconfigured",order:{_id:"current"},sales_consultant:{_id:"unconfigured"},
      lineitem_sku:"S200M1XNAH",lineitem_quantity:1,lineitem_title:"未配置销售的商品",lineitem_price_fcy:60,lineitem_price_usd:120,
      lookup_8e2853ef075:[]});
    for (const [id,sku] of [["l-accessory","REORDER-ACCESSORY"],["l-shipping","SHIPPING"],["l-vat","VAT"]]) {
      example.order_details.push({_id:id,order:{_id:"current"},sales_consultant:{_id:"s"},lineitem_sku:sku,
        lineitem_quantity:1,lineitem_title:id,lineitem_price_fcy:20,lineitem_price_usd:20,lookup_8e2853ef075:[]});
    }
    example.commercial_invoice=[];
    example.commercial_invoice_item=[];
    example.order_fulfillment_line=[];
    function sell(id,orderId,month,store,lines,opts={}) {
      example.commercial_invoice.push({_id:id,ci_no:id,order:{_id:orderId},customer:{_id:store},
        invoice_date:ms(month,3),type:"order",currency:"EUR",status:"option_a6e504448bc",
        subtotal_amount:lines.reduce((n,x)=>n+x[1],0),...opts});
      for (const [orderDetail,amount] of lines) {
        const key=id+"-"+orderDetail;
        example.order_fulfillment_line.push({_id:key,fulfilled_at:ms(month,2),fulfilled_quantity:1,commercial_invoice:{_id:id}});
        example.commercial_invoice_item.push({_id:"row-"+key,commercial_invoice:{_id:id},order_detail:{_id:orderDetail},
          fulfillment_line:{_id:key},quantity:1,amount,unit_price:amount+10,discount:10});
      }
    }
    sell("first-october","first",10,"ci-store",[["l-first",60],["case-item",10]]);
    sell("first-november","first",11,"ci-store",[["l-first",80]]);
    sell("reorder","current",11,"ci-store",[["l-current",100]]);
    sell("reorder-accessory","current",11,"ci-store",[["l-accessory",30],["l-shipping",5],["l-vat",2]]);
    sell("shared-ci","current",11,"ci-store",[["l-current",10],["l-unconfigured",5]]);
    sell("unconfigured-ci","current",11,"hidden-store",[["l-unconfigured",20]]);
    sell("cancelled-ci","current",11,"ci-store",[["l-current",20]],{status:"option_22aeac6ec92"});
    sell("after-sale-ci","current",11,"ci-store",[["l-current",20]],{type:"after_sales"});
    await call("/api/finance/rules/staff",{staff_id:"s",starter_rate:.08,reorder_rate:.1,signing_fee:150,
      signing_fee_currency:"EUR",settlement_currency:"EUR"});
    const route="/api/finance/accruals?period=";
    const {items:[first]}=await call(route+"2026-10");
    assert.deepEqual([first.store_name,first.staff_name,first.base,first.commission,first.signing_fee],
      ["发货门店","测试员工",60,4.8,150]);
    assert.equal(first.shipped_at,ms(10,2));
    assert.equal(first.lines[1].included,false);
    assert.equal(first.commission_id,"first:s");
    const november=await call(route+"2026-11");
    assert.equal(november.total,7);
    const next=november.items.find(x=>x.ci_id==="first-november");
    assert.deepEqual([next.base,next.commission,next.signing_fee],[80,6.4,0]);
    const reorder=november.items.find(x=>x.ci_id==="reorder");
    assert.deepEqual([reorder.staff_id,reorder.commission,reorder.order_kind,reorder.rate],["s",10,"reorder",.1]);
    assert.equal(reorder.commission_id,"current:s");
    const accessory=november.items.find(x=>x.ci_id==="reorder-accessory");
    assert.deepEqual([accessory.base,accessory.commission],[30,3]);
    assert.equal(accessory.lines.find(x=>x.sku==="REORDER-ACCESSORY").included,true);
    assert.equal(accessory.lines.find(x=>x.sku==="SHIPPING").included,false);
    assert.equal(accessory.lines.find(x=>x.sku==="VAT").included,false);
    const shared=november.items.filter(x=>x.ci_id==="shared-ci");
    assert.equal(shared.length,2);
    assert.deepEqual(new Set(shared.map(x=>x.staff_id)),new Set(["s","unconfigured"]));
    assert.equal(shared.find(x=>x.staff_id==="s").commission,1);
    assert.equal(november.items.find(x=>x.ci_id==="cancelled-ci").commission,null);
    const unconfigured=november.items.find(x=>x.ci_id==="unconfigured-ci");
    assert.equal(unconfigured.staff_id,"unconfigured");
    assert.equal(unconfigured.commission,null);
    assert.ok(unconfigured.issues.includes("销售未配置佣金规则"));
    assert.equal((await call(route+"2026-11&staff_id=unconfigured")).total,0);
    assert.equal((await call(route+"2026-11&staff_id=s")).total,5);
    assert.equal((await call("/api/finance/settlements?period=2026-11")).total,0);
    const order=await call("/api/finance/orders/current?invoices=0");
    assert.equal(order.commissions[0].commission_id,"current:s");
    const ledger=await call("/api/finance/commissions/current%3As");
    assert.equal(ledger.payable_month,"2026-11");
    assert.equal(ledger.settlement_status,"eligible");
    assert.equal(ledger.accrual_entries.length,4);
    assert.equal(ledger.accrual_entries.find(x=>x.source_id==="reorder").amount,10);
    assert.equal(ledger.commission_amount,12.95);
    assert.equal(DB.prepare("SELECT count(*) AS n FROM order_commission_rule WHERE staff_id='s'").bind().first().n,2);
  } finally {
    Object.assign(example,baseline);
    delete example.commercial_invoice_item;
    delete example.order_fulfillment_line;
    globalThis.fetch=originalFetch;
  }
});
