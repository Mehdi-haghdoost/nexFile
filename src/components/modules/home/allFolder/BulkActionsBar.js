"use client";

import { useState } from 'react';
import useFilesStore from '@/store/features/files/filesStore';
import useModalStore from '@/store/ui/modalStore';
import { api } from '@/lib/fetchWithAuth';
import { showConfirmDialog } from '@/lib/sweetAlert';
import { showErrorToast, showSuccessToast } from '@/lib/toast';
import { downloadFile } from '@/utils/files/downloadFile';
import { getItemPermissions } from '@/utils/sharing/itemPermissions';

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

// Turns a refused or broken response into an error carrying the server's message
const readResult = async (response, fallback) => {
    const data = await response.json().catch(() => null);
    if (!response.ok || data?.success === false) throw new Error(data?.message || fallback);
    return data;
};

// Runs a request for every selected file, so one failure never stops the rest
const runForEach = async (files, request) => {
    const succeeded = [];
    const failed = [];

    for (const file of files) {
        try {
            succeeded.push({ file, data: await request(file) });
        } catch (error) {
            failed.push({ file, message: error.message });
        }
    }

    return { succeeded, failed };
};

// The first reason is shown, since one refusal usually explains the rest
const reportFailures = (failed, verb) => {
    const reasons = failed.filter((item) => item.message !== 'Session expired');
    if (!reasons.length) return;

    showErrorToast(
        reasons.length === 1
            ? reasons[0].message || `Could not ${verb} one file`
            : `Could not ${verb} ${plural(reasons.length, 'file')}: ${reasons[0].message}`
    );
};

const BulkActionsBar = ({ selectedFiles }) => {
    const { clearSelection, removeFile, updateFile } = useFilesStore();
    const { openModal } = useModalStore();
    const [isLoading, setIsLoading] = useState(false);

    const selectedCount = selectedFiles.length;

    // Starring, moving and copying stay with the owner; deleting follows the trash rule for every file
    const ownsAll = selectedFiles.every((file) => getItemPermissions(file).isOwner);
    const canTrashAll = selectedFiles.every((file) => getItemPermissions(file).canTrash);

    // Move and Copy open a modal for one item, so they are offered for a single file only
    const singleOwned = selectedCount === 1 && ownsAll;

    const handleBulkDelete = async () => {
        const confirmed = await showConfirmDialog({
            title: `Delete ${plural(selectedCount, 'file')}?`,
            text: 'They will go to the trash, where the owner can restore them.',
            confirmButtonText: 'Move to trash',
            cancelButtonText: 'Cancel',
        });
        if (!confirmed) return;

        setIsLoading(true);
        try {
            const { succeeded, failed } = await runForEach(selectedFiles, async (file) =>
                readResult(await api.delete(`/api/files/${file.id}`), 'Failed to delete file')
            );

            succeeded.forEach(({ file }) => removeFile(file.id));
            if (succeeded.length) showSuccessToast(`Moved ${plural(succeeded.length, 'file')} to trash`);
            reportFailures(failed, 'delete');

            clearSelection();
        } finally {
            setIsLoading(false);
        }
    };

    // Stars them all, or unstars them all when every one is already starred
    const handleBulkStar = async () => {
        const isStarred = !selectedFiles.every((file) => file.isStarred);

        setIsLoading(true);
        try {
            const { succeeded, failed } = await runForEach(selectedFiles, async (file) =>
                readResult(await api.patch(`/api/files/${file.id}/star`, { isStarred }), 'Failed to update star status')
            );

            succeeded.forEach(({ file, data }) => updateFile(file.id, { isStarred: data?.file?.isStarred ?? isStarred }));
            if (succeeded.length) {
                showSuccessToast(`${isStarred ? 'Starred' : 'Unstarred'} ${plural(succeeded.length, 'file')}`);
            }
            reportFailures(failed, isStarred ? 'star' : 'unstar');

            clearSelection();
        } finally {
            setIsLoading(false);
        }
    };

    const handleBulkMove = () => openModal('move', selectedFiles[0]);

    const handleBulkCopy = () => openModal('copyFile', selectedFiles[0]);

    // Paper docs live in the app and have no stored file to download
    const handleBulkDownload = async () => {
        const downloadable = selectedFiles.filter((file) => file.mimeType !== 'application/paper');

        if (!downloadable.length) {
            showErrorToast('Paper docs open in the app and cannot be downloaded');
            return;
        }

        setIsLoading(true);
        try {
            const { succeeded, failed } = await runForEach(downloadable, (file) => downloadFile(file));

            if (succeeded.length) showSuccessToast(`Downloading ${plural(succeeded.length, 'file')}`);
            reportFailures(failed, 'download');
        } finally {
            setIsLoading(false);
        }
    };

    if (selectedCount === 0) return null;

    return (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 animate-slide-up">
            <div className="flex items-center gap-3 px-6 py-3 bg-white dark:bg-neutral-800 rounded-2xl shadow-2xl border border-gray-200 dark:border-neutral-700">
                {/* Selected Count */}
                <div className="flex items-center gap-2 pr-3 border-r border-gray-200 dark:border-neutral-700">
                    <div className="w-8 h-8 rounded-full bg-primary-100 dark:bg-primary-500/20 flex items-center justify-center">
                        <span className="text-sm font-bold text-primary-600 dark:text-primary-400">
                            {selectedCount}
                        </span>
                    </div>
                    <span className="text-sm font-medium text-gray-700 dark:text-gray-300">
                        selected
                    </span>
                </div>

                {/* Actions */}
                <div className="flex items-center gap-2">
                    {/* Star */}
                    {ownsAll && (
                        <button
                            onClick={handleBulkStar}
                            disabled={isLoading}
                            className="p-2 hover:bg-gray-100 dark:hover:bg-neutral-700 rounded-lg transition-colors disabled:opacity-50"
                            title="Star selected"
                            aria-label="Star selected"
                        >
                            <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-gray-600 dark:text-gray-400">
                                <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
                            </svg>
                        </button>
                    )}

                    {/* Move */}
                    {singleOwned && (
                        <button
                            onClick={handleBulkMove}
                            disabled={isLoading}
                            className="p-2 hover:bg-gray-100 dark:hover:bg-neutral-700 rounded-lg transition-colors disabled:opacity-50"
                            title="Move"
                            aria-label="Move"
                        >
                            <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-gray-600 dark:text-gray-400">
                                <path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/>
                                <polyline points="13 2 13 9 20 9"/>
                            </svg>
                        </button>
                    )}

                    {/* Copy */}
                    {singleOwned && (
                        <button
                            onClick={handleBulkCopy}
                            disabled={isLoading}
                            className="p-2 hover:bg-gray-100 dark:hover:bg-neutral-700 rounded-lg transition-colors disabled:opacity-50"
                            title="Make a copy"
                            aria-label="Make a copy"
                        >
                            <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-gray-600 dark:text-gray-400">
                                <rect x="9" y="9" width="13" height="13" rx="2" ry="2"/>
                                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
                            </svg>
                        </button>
                    )}

                    {/* Download */}
                    <button
                        onClick={handleBulkDownload}
                        disabled={isLoading}
                        className="p-2 hover:bg-gray-100 dark:hover:bg-neutral-700 rounded-lg transition-colors disabled:opacity-50"
                        title="Download selected"
                        aria-label="Download selected"
                    >
                        <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-gray-600 dark:text-gray-400">
                            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
                            <polyline points="7 10 12 15 17 10"/>
                            <line x1="12" y1="15" x2="12" y2="3"/>
                        </svg>
                    </button>

                    {canTrashAll && (
                        <>
                            {/* Divider */}
                            <div className="w-px h-6 bg-gray-200 dark:bg-neutral-700 mx-1"></div>

                            {/* Delete */}
                            <button
                                onClick={handleBulkDelete}
                                disabled={isLoading}
                                className="p-2 hover:bg-red-50 dark:hover:bg-red-500/10 rounded-lg transition-colors disabled:opacity-50"
                                title="Delete selected"
                                aria-label="Delete selected"
                            >
                                <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-red-600 dark:text-red-400">
                                    <polyline points="3 6 5 6 21 6"/>
                                    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
                                    <line x1="10" y1="11" x2="10" y2="17"/>
                                    <line x1="14" y1="11" x2="14" y2="17"/>
                                </svg>
                            </button>
                        </>
                    )}
                </div>

                {/* Cancel */}
                <button
                    onClick={clearSelection}
                    className="ml-2 px-3 py-1.5 text-sm font-medium text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-neutral-700 rounded-lg transition-colors"
                >
                    Cancel
                </button>
            </div>
        </div>
    );
};

export default BulkActionsBar;