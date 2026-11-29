import{c as h,m as p,a as b,r as v,e as m,h as N,w}from"./index-o3s5YgVz.js";/**
 * @license lucide-react v1.12.0 - ISC
 *
 * This source code is licensed under the ISC license.
 * See the LICENSE file in the root directory of this source tree.
 */const C=[["circle",{cx:"12",cy:"12",r:"10",key:"1mglay"}],["path",{d:"M12 6v6l4 2",key:"mmk7yg"}]],I=h("clock",C);/**
 * @license lucide-react v1.12.0 - ISC
 *
 * This source code is licensed under the ISC license.
 * See the LICENSE file in the root directory of this source tree.
 */const S=[["path",{d:"M5 12h14",key:"1ays0h"}]],O=h("minus",S);/**
 * @license lucide-react v1.12.0 - ISC
 *
 * This source code is licensed under the ISC license.
 * See the LICENSE file in the root directory of this source tree.
 */const M=[["path",{d:"M5 12h14",key:"1ays0h"}],["path",{d:"M12 5v14",key:"s699le"}]],P=h("plus",M),f=t=>t.map(r=>{var n;const s=Number(((n=r.product)==null?void 0:n.inner_boxes_per_outer_box)||0),i=r.orderBy||(s>0?"cartons":"pairs"),a=Number(r.qty_ordered??1);return{finished_good_id:r.finished_good_id,qty_ordered:i==="cartons"&&s>0?a*s:a}});function R(t,r){const s=p(),{showToast:i}=b(),[a,n]=v.useState(!1);return{reserveStock:async c=>{var g,y;if(!(!t||a||!c.length)){n(!0);try{let e=[];try{await m.createBooking(f(c),t)}catch(d){const u=(g=d.data)==null?void 0:g.blocked_items;if(((y=d.data)==null?void 0:y.code)!=="PRODUCT_NOT_BOOKABLE"||!Array.isArray(u)||!u.length)throw d;const _=new Set(u.map(o=>Number(o.finished_good_id)));e=c.filter(o=>_.has(Number(o.finished_good_id)));const l=c.filter(o=>!_.has(Number(o.finished_good_id)));if(!e.length||!l.length)throw d;const k=u.map(o=>o.message||o.product_name);if(!window.confirm(["These products require direct checkout and will stay in your cart.",k.join(`
`),`Reserve the other ${l.length} ${l.length===1?"product":"products"} for 48 hours?`].join(`

`)))return;await m.createBooking(f(l),t)}r(e),e.length?localStorage.setItem("userCart",JSON.stringify(e)):localStorage.removeItem("userCart"),N("bookings"),i({title:"Stock reserved",message:e.length?"Your booking is held for 48 hours. Products that require direct checkout are still in your cart.":"Your booking is held for 48 hours.",tone:"success"}),s("/my-bookings")}catch(e){i({title:"Could not reserve stock",message:w(e),tone:"error"})}finally{n(!1)}}},reserving:a}}export{I as C,O as M,P,f as i,R as u};
