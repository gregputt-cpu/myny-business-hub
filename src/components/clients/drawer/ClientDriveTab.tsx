import React from 'react';
import { Folder, ExternalLink, FolderPlus } from 'lucide-react';
import type { ClientProfile360 } from '../../../db/queries';

export interface ClientDriveTabProps {
  client: NonNullable<ClientProfile360['client']>;
}

export const ClientDriveTab: React.FC<ClientDriveTabProps> = ({ client }) => {
  return (
    <div className="space-y-5">
      <div className="p-4 bg-slate-950 border border-slate-800 rounded-2xl flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
        <div className="flex items-center space-x-3">
          <div className="p-2.5 bg-blue-950/80 border border-blue-800 text-blue-400 rounded-xl">
            <Folder className="w-5 h-5" />
          </div>
          <div>
            <h4 className="text-sm font-bold text-slate-100">Client Google Drive Folder</h4>
            <p className="text-xs text-slate-400 mt-0.5">
              {client.driveFolderUrl
                ? 'Connected to dedicated client folder'
                : 'No Drive folder linked yet'}
            </p>
          </div>
        </div>

        {client.driveFolderUrl ? (
          <a
            href={client.driveFolderUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white font-semibold text-xs rounded-xl shadow-lg shadow-blue-950/40 flex items-center space-x-2 transition"
          >
            <span>Open Drive Folder</span>
            <ExternalLink className="w-3.5 h-3.5" />
          </a>
        ) : (
          <button
            onClick={() => alert(`Creating Drive folder for "${client.fullName}" under MYNY parent root...`)}
            className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold text-xs rounded-xl border border-slate-700 flex items-center space-x-1.5 transition"
          >
            <FolderPlus className="w-4 h-4 text-emerald-400" />
            <span>Create Drive Folder</span>
          </button>
        )}
      </div>

      {/* Document Browser Preview */}
      <div className="space-y-2">
        <h4 className="text-xs font-bold text-slate-400 uppercase tracking-wider">
          Client Documents & Files
        </h4>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="p-3.5 bg-slate-950 border border-slate-800 rounded-xl flex items-center justify-between text-xs hover:border-slate-700 transition">
            <div className="flex items-center space-x-2.5">
              <div className="w-8 h-8 rounded-lg bg-emerald-950/80 border border-emerald-800 text-emerald-400 flex items-center justify-center font-bold text-[10px]">
                PDF
              </div>
              <div>
                <div className="font-semibold text-slate-200">PAR-Q Form (Signed)</div>
                <div className="text-[10px] text-slate-500">Updated 2 weeks ago</div>
              </div>
            </div>
            <span className="text-xs text-slate-400 font-mono">Verified ✓</span>
          </div>

          <div className="p-3.5 bg-slate-950 border border-slate-800 rounded-xl flex items-center justify-between text-xs hover:border-slate-700 transition">
            <div className="flex items-center space-x-2.5">
              <div className="w-8 h-8 rounded-lg bg-blue-950/80 border border-blue-800 text-blue-400 flex items-center justify-center font-bold text-[10px]">
                DOC
              </div>
              <div>
                <div className="font-semibold text-slate-200">Workout Plan & Goals</div>
                <div className="text-[10px] text-slate-500">Updated this week</div>
              </div>
            </div>
            <span className="text-xs text-blue-400 font-mono">View</span>
          </div>
        </div>
      </div>
    </div>
  );
};
