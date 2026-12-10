import { CloseIcon } from '@/components/ui/icons';

const ShareModalHeader = ({ onClose, isLoading, fileName, fileType = 'folder' }) => {
    return (
        <div className="flex items-center justify-between gap-2 mb-4 sm:mb-6">
            {/* Takes the width left beside the close button, so a long name is cut short instead of pushing it out */}
            <div className="flex items-center gap-2 sm:gap-3 flex-1 min-w-0">
                <h2 dir='auto' title={`Share ${fileType} "${fileName}"`} className="text-base sm:text-lg font-medium text-neutral-500 dark:text-white truncate min-w-0">
                    Share {fileType} "{fileName}"
                </h2>
            </div>
            <button
                type='button'
                onClick={onClose}
                aria-label='Close'
                disabled={isLoading}
                className="p-1.5 sm:p-2 hover:bg-gray-100 dark:hover:bg-neutral-800 rounded-full transition-colors disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
            >
                <CloseIcon />
            </button>
        </div>
    );
};

export default ShareModalHeader;