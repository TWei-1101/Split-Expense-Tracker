// Only revoke sharing membership. Historical split participants and expenses
// must stay intact so leaving cannot change anyone's outstanding balance.
export async function leaveGroupBook({ uid, groupRef, transact }) {
  if (!uid) throw new Error('請先登入。');
  await transact(async transaction => {
    const snapshot = await transaction.get(groupRef);
    if (!snapshot.exists()) return;
    const group = snapshot.data();
    if (group.owner === uid) throw new Error('擁有者不能退出自己的帳本。');
    const members = Array.isArray(group.members) ? group.members : [];
    if (!members.includes(uid)) return;
    transaction.update(groupRef, { members: members.filter(member => member !== uid) });
  });
}
