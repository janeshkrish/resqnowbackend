// A person's own photos and documents, when their account is deleted. The `files` rows go with the
// account; files kept in the storage bucket (services/fileStorage.js) go once that is final.

/** Deletes the rows and returns the names of those files in the bucket. */
export async function takeAccountFiles(connection, ownerType, ownerId) {
  const [rows] = await connection.query(
    "SELECT storage_key FROM files WHERE owner_type = ? AND owner_id = ? AND storage_key IS NOT NULL",
    [ownerType, ownerId]
  );
  await connection.execute("DELETE FROM files WHERE owner_type = ? AND owner_id = ?", [ownerType, ownerId]);
  return rows.map((row) => row.storage_key);
}

const serverBucket = async () => (await import("./fileStorage.js")).getFileBucket();

/** Never fails: the account is gone by now. What the bucket would not delete is logged, to delete by hand. */
export async function removeFromBucket(keys, getBucket = serverBucket) {
  if (!keys.length) return;
  let left = keys;
  let reason = "no bucket is set";
  try {
    const bucket = await getBucket();
    if (bucket) {
      const results = await Promise.allSettled(keys.map((key) => bucket.remove(key)));
      left = keys.filter((_key, index) => results[index].status === "rejected");
      reason = results.find((result) => result.status === "rejected")?.reason?.message;
    }
  } catch (error) {
    reason = error?.message;
  }
  if (left.length) console.error(`[Admin delete] ${left.length} stored file(s) of a deleted account are still in the bucket (${reason}): ${left.join(", ")}`);
}
