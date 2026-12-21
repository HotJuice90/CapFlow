import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import * as DocumentPicker from 'expo-document-picker';
import type { AppData } from '@/storage/types';
import { uid } from '@/utils/id';
import { backupFileName, parseBackup, serializeBackup, type ParsedBackup } from './format';

async function shareText(fileName: string, text: string): Promise<boolean> {
  if (!(await Sharing.isAvailableAsync())) return false;
  const uri = (FileSystem.cacheDirectory ?? '') + fileName;
  await FileSystem.writeAsStringAsync(uri, text);
  await Sharing.shareAsync(uri, {
    mimeType: 'application/json',
    dialogTitle: 'Экспорт данных CapFlow',
    UTI: 'public.json',
  });
  return true;
}

/** Экспорт всех данных в JSON-файл и системный шеринг (сохранить в Файлы/Drive/отправить). */
export async function exportData(data: AppData): Promise<boolean> {
  const logoFiles: Record<string, string> = {};
  for (const org of data.organizations) {
    if (!org.customImageUri) continue;
    try {
      logoFiles[org.id] = await FileSystem.readAsStringAsync(org.customImageUri, { encoding: 'base64' });
    } catch {
      // картинки уже нет на диске — это не повод оставить человека без копии
    }
  }
  return shareText(backupFileName(), serializeBackup(data, logoFiles));
}

/** Аварийная копия как есть: её не смогло прочитать само приложение. */
export function exportRescue(raw: string): Promise<boolean> {
  return shareText('capflow-rescue.json', raw);
}

/** Выбор файла и разбор. Ничего не меняет в приложении. null — отмена. */
export async function pickBackup(): Promise<ParsedBackup | null> {
  const res = await DocumentPicker.getDocumentAsync({
    type: ['application/json', 'text/plain', '*/*'],
    copyToCacheDirectory: true,
  });
  if (res.canceled) return null;
  const file = res.assets?.[0];
  if (!file) return null;
  return parseBackup(await FileSystem.readAsStringAsync(file.uri));
}

/** Раскладывает картинки площадок на диск этого телефона и возвращает готовые данные. */
export async function restoreLogos({ data, logoFiles }: ParsedBackup): Promise<AppData> {
  const dir = `${FileSystem.documentDirectory}org-logos/`;
  const organizations = await Promise.all(data.organizations.map(async (org) => {
    if (!org.customImageUri) return org;
    try {
      if (logoFiles[org.id]) {
        await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
        const dest = `${dir}${uid('logo-')}.jpg`;
        await FileSystem.writeAsStringAsync(dest, logoFiles[org.id], { encoding: 'base64' });
        return { ...org, customImageUri: dest };
      }
      // копия до 0.9.103: картинка внутри не лежит, но на том же телефоне файл цел
      if ((await FileSystem.getInfoAsync(org.customImageUri)).exists) return org;
    } catch {
      // без картинки площадка покажется со своей иконкой по типу
    }
    return { ...org, customImageUri: undefined };
  }));
  return { ...data, organizations };
}
