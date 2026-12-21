/** Open a Material UI select through the same pointer event as a user. */
export function openSelect(element:Element|null):void {
 if(!element)throw Error('Select control missing');
 element.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0}));
}

/** Wait for a mounted read to render its outcome, within the case's own deadline. */
export async function waitForMountedCondition(ready:()=>unknown, description:string):Promise<void> {
 const deadline=performance.now()+4000;
 while(!ready()){
  if(performance.now()>=deadline)throw Error(description);
  await new Promise(resolve=>setTimeout(resolve,16));
 }
}
