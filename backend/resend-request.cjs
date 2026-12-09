'use strict';
// One wire-level request for transactional order emails. Callers retain their
// own approval, payload sealing, response interpretation and retry policy.
// Never reserialize the payload or follow a redirect with provider credentials.
function postEmail(env,{payload,idempotencyKey,signal},transport=globalThis.fetch){
 return transport('https://api.resend.com/emails',{
  method:'POST',redirect:'manual',...(signal?{signal}:{}),
  headers:{Authorization:'Bearer '+env.RESEND_API_KEY,'Content-Type':'application/json','Idempotency-Key':idempotencyKey},
  body:payload
 });
}
module.exports={postEmail};
