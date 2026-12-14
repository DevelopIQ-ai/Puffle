export const PRIVATE_VISIBLE_SOURCE = `const rendered=e=>{
  if(!e)return false;
  for(let p=e;p;p=p.parentElement){
    if(p.hidden||p.inert||(p.getAttribute('aria-hidden')||'').trim().toLowerCase()==='true')return false;
    const s=getComputedStyle(p);
    if(s.display==='none'||['hidden','collapse'].includes(s.visibility)||s.opacity==='0'||s.getPropertyValue('content-visibility')==='hidden')return false;
  }
  return true;
};
const inView=(e,rects)=>rects.some(r=>{
  let left=Math.max(0,r.left),right=Math.min(innerWidth,r.right),top=Math.max(0,r.top),bottom=Math.min(innerHeight,r.bottom);
  for(let p=e.parentElement;p;p=p.parentElement){
    // The root scrolling box moves with the document. Its scrollport is
    // already bounded by innerWidth/innerHeight above.
    if(p===document.scrollingElement)continue;
    const style=getComputedStyle(p),bounds=p.getBoundingClientRect();
    if(['hidden','clip','auto','scroll'].includes(style.overflowX)){left=Math.max(left,bounds.left);right=Math.min(right,bounds.right);}
    if(['hidden','clip','auto','scroll'].includes(style.overflowY)){top=Math.max(top,bounds.top);bottom=Math.min(bottom,bounds.bottom);}
  }
  return r.width>0&&r.height>0&&right>left&&bottom>top;
});
const visible=e=>rendered(e)&&(getComputedStyle(e).display==='contents'||inView(e,[...e.getClientRects()]));`;
