// Registry-driven presentation only; no device or toolkit-specific switches.
export function deriveCapabilityGroups(components,definitions,capabilities,hosts=[]){
 const definitionsById=new Map(definitions.map(g=>[g.id,g]));
 const grouped=new Map();
 for(const component of components||[]){
  const group=definitionsById.get(component.group);
  if(!group)throw new Error("Unknown capability group "+component.group);
  if(!grouped.has(group.id))grouped.set(group.id,{...group,components:[]});
  grouped.get(group.id).components.push(component);
 }
 const availableIds=new Set(capabilities.filter(c=>c.state==="available").map(c=>c.id));
 const result=[...grouped.values()].sort((a,b)=>a.level-b.level).map(group=>{
  const components=group.components.map(c=>({...c,platformAvailable:c.capabilityIds.length>0&&c.capabilityIds.every(id=>availableIds.has(id))}));
  const required=components.filter(c=>c.required);
  const validated=required.length>0&&required.every(c=>c.validation==="validated");
  const supported=validated&&required.every(c=>c.platformAvailable);
  const available=supported&&hosts.some(h=>required.every(c=>c.capabilityIds.every(id=>h.capabilities.includes(id))));
  return {...group,components,state:validated?"validated":components.some(c=>c.validation!=="planned")?"pilot":"planned",supported,available};
 });
 return {groups:result,supportedLevel:Math.max(0,...result.filter(g=>g.supported).map(g=>g.level)),availableLevel:Math.max(0,...result.filter(g=>g.available).map(g=>g.level))};
}
