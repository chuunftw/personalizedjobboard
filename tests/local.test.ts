import {test} from 'node:test'
import assert from 'node:assert/strict'
import {local} from '../core/local'
test('private actions accept local same-origin clients only',()=>{
  function allowed(host:string,origin:string){
    return local(new Request('http://localhost/api/board',{method:'POST',headers:{host,origin}}))
  }
  assert.equal(allowed('127.0.0.1:3000','http://127.0.0.1:3000'),true)
  assert.equal(allowed('localhost:3000','http://localhost:3000'),true)
  assert.equal(allowed('localhost:3000','https://example.org'),false)
  assert.equal(allowed('example.org','http://example.org'),false)
  assert.equal(allowed('localhost',''),false)
})