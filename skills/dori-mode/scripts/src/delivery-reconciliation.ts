export const deliveryReconciliation = (key: string, operationId?: string): string => {
  const inbox = `Run dori mail list in operator context and check inbox rows for ${key}${operationId ? ` (last known operation ID: ${JSON.stringify(operationId)})` : ""}, especially unknown or sending rows.`;
  const receipt = key === "lead"
    ? `From the current scoped lead, run dori input-status lead --operation-id${operationId?.startsWith("-") ? "=" : " "}${operationId ? `'${operationId.replace(/'/g, "'\\''")}'` : "ID (replace ID with the operation ID from the inbox)"}, if the attachment allows receipt lookup.`
    : "The dori input-status KEY --operation-id ID lookup is attached-lead only.";
  return `${inbox} ${receipt} Do not resend unless the exact operation is confirmed missing or queued. A failed lookup is not confirmation.`;
};
