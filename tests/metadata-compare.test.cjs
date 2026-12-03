const test=require('node:test');
const assert=require('node:assert/strict');
test('metadata comparison preserves missing keys, nested edits, array order, and JSON types',async()=>{
  const {metadataRelation,copyMetadata}=await import('../metadata-compare.js');
  const stored={integrity:'PRIVATE ID',note:{b:2,a:1},items:[1,2],nullable:null};
  assert.equal(metadataRelation({note:{a:1,b:2}},stored),'subset');
  assert.equal(metadataRelation({items:[1,2],nullable:null,note:{a:1,b:2},integrity:'PRIVATE ID'},stored),'same');
  for(const incoming of [{extra:null},{note:{a:1}},{note:{a:2,b:2}},{items:[2,1]},{nullable:'null'}])assert.equal(metadataRelation(incoming,stored),'different');
  assert.equal(metadataRelation({},null),'unavailable');
  assert.equal(metadataRelation([],stored),'unavailable');
  const snapshot=copyMetadata([{chat_metadata:stored}]);stored.note.a=99;
  assert.equal(snapshot.note.a,1);
});
