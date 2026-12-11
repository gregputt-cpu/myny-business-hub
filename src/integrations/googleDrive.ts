export interface DriveFileItem {
  id: string;
  name: string;
  mimeType: string;
  modifiedTime: string;
  sizeBytes?: number;
  webViewLink: string;
}

/**
 * Builds standard Google Drive web link and Android native app intent URI
 */
export function buildDriveFolderLinks(folderId: string) {
  return {
    webUrl: `https://drive.google.com/drive/folders/${folderId}`,
    androidAppIntent: `intent://drive.google.com/drive/folders/${folderId}#Intent;scheme=https;package=com.google.android.apps.docs;end`,
  };
}

/**
 * Simulates standard initial client folder scaffolding
 */
export function scaffoldClientDriveFolder(clientName: string, parentFolderId?: string) {
  const safeName = clientName.replace(/[/\\?%*:|"<>]/g, '-').trim();
  const folderId = `drive_folder_${Buffer.from(safeName).toString('hex').slice(0, 16)}`;
  return {
    folderId,
    folderName: safeName,
    parentFolderId: parentFolderId || 'myny_clients_root_folder',
    folderUrl: `https://drive.google.com/drive/folders/${folderId}`,
  };
}
