
import File from "@/models/File";
import Folder from "@/models/Folder";
import path from "path";
import fs from "fs/promises";
import cloudinary from "@/lib/cloudinary";
import { FolderService } from "@/utils/folders/folderService";

export class FileService {
  static async createFile(fileData, userId) {
    try {
      const file = await File.create({
        ...fileData,
        owner: userId,
      });

      if (file.folder) {
        await Folder.findByIdAndUpdate(file.folder, {
          $inc: { filesCount: 1, totalSize: file.size },
          lastActivity: new Date(),
        });
      }

      return file;
    } catch (error) {
      console.error("Error creating file in DB:", error);
      throw error;
    }
  }

  static async getUserFiles(userId, options = {}) {
    const { folder = null, includeDeleted = false } = options;

    const query = {
      owner: userId,
      folder,
    };

    if (!includeDeleted) {
      query.isDeleted = false;
    }

    return await File.find(query).sort({ createdAt: -1 });
  }

  static async getFileById(fileId, userId) {
    return await File.findOne({
      _id: fileId,
      owner: userId,
    });
  }

  static async updateFile(fileId, userId, updateData) {
    return await File.findOneAndUpdate(
      {
        _id: fileId,
        owner: userId,
        isDeleted: false,
      },
      updateData,
      { new: true, runValidators: true }
    );
  }

  static async softDeleteFile(fileId, userId) {
    const file = await File.findOneAndUpdate(
      {
        _id: fileId,
        owner: userId,
        isDeleted: false,
      },
      {
        $set: {
          isDeleted: true,
          deletedAt: new Date(),
        },
      },
      { new: true }
    );

    if (!file) {
      const existingFile = await File.findOne({
        _id: fileId,
        owner: userId,
      });

      if (!existingFile) {
        throw new Error("File not found");
      }

      return existingFile;
    }

    if (file.folder) {
      try {
        await Folder.findByIdAndUpdate(file.folder, {
          $inc: { filesCount: -1, totalSize: -file.size },
          lastActivity: new Date(),
        });
      } catch (error) {
        console.error(
          `Folder ${file.folder} not decremented for file ${file._id}:`,
          error.message
        );
      }
    }

    return file;
  }

  static async restoreFile(fileId, userId) {
    const file = await File.findOneAndUpdate(
      {
        _id: fileId,
        owner: userId,
        isDeleted: true,
      },
      {
        $set: {
          isDeleted: false,
          deletedAt: null,
        },
      },
      { new: true }
    );

    if (!file) {
      const existingFile = await File.findOne({
        _id: fileId,
        owner: userId,
      });

      if (!existingFile) {
        throw new Error("File not found");
      }

      return existingFile;
    }

    if (file.folder) {
      await Folder.findByIdAndUpdate(file.folder, {
        $inc: { filesCount: 1, totalSize: file.size },
        lastActivity: new Date(),
      });
    }

    return file;
  }

  static async destroyFileAsset(file) {
    if (!file.cloudinaryId) return { ok: true };

    try {
      const result = await cloudinary.uploader.destroy(file.cloudinaryId, {
        resource_type: file.metadata?.resourceType || "raw",
      });

      if (result?.result === "ok" || result?.result === "not found") {
        return { ok: true };
      }

      console.error(
        `Cloudinary destroy returned '${result?.result}' for ${file.name}`
      );

      return { ok: false, reason: result?.result || "unknown" };
    } catch (error) {
      console.error(
        `Cloudinary destroy failed for ${file.name}:`,
        error.message
      );

      return { ok: false, reason: error.message };
    }
  }

  static async permanentDeleteFile(fileId, userId) {
    const file = await File.findOne({
      _id: fileId,
      owner: userId,
      isDeleted: true,
    });

    if (!file) {
      throw new Error("File not found or not in trash");
    }

    const destroyed = await this.destroyFileAsset(file);

    if (!destroyed.ok) {
      throw new Error(
        `Could not remove ${file.name} from storage. Please try again.`
      );
    }

    await File.findByIdAndDelete(fileId);

    return file;
  }

  static async moveFile(fileId, userId, newFolderId) {
    const file = await File.findOne({
      _id: fileId,
      owner: userId,
      isDeleted: false,
    });

    if (!file) {
      throw new Error("File not found");
    }

    const oldFolderId = file.folder;
    const targetFolderId = newFolderId || null;

    // Validate the destination folder before moving the file
    if (targetFolderId) {
      const targetFolder = await Folder.findOne({
        _id: targetFolderId,
        owner: userId,
        isDeleted: false,
      });

      if (!targetFolder) {
        throw new Error("Destination folder not found");
      }
    }

    // Avoid changing counters when the file is already in the target folder
    if (
      (oldFolderId?.toString() || null) ===
      (targetFolderId?.toString() || null)
    ) {
      return file;
    }

   

    // Move only if the file is still in its original folder
    const moved = await File.findOneAndUpdate(
      {
        _id: fileId,
        owner: userId,
        isDeleted: false,
        folder: oldFolderId ?? null,
      },
      {
        $set: { folder: targetFolderId },
      },
      { new: true }
    );

   
    if (!moved) {
      throw new Error("File was moved by another request");
    }

    // Log counter failures instead of reporting the completed move as failed
    try {
      if (oldFolderId) {
        await Folder.findByIdAndUpdate(oldFolderId, {
          $inc: {
            filesCount: -1,
            totalSize: -moved.size,
          },
          lastActivity: new Date(),
        });
      }

      if (targetFolderId) {
        await Folder.findByIdAndUpdate(targetFolderId, {
          $inc: {
            filesCount: 1,
            totalSize: moved.size,
          },
          lastActivity: new Date(),
        });
      }
    } catch (error) {
      console.error(
        `Counters not moved for file ${moved._id} from ${oldFolderId} to ${targetFolderId}:`,
        error.message
      );
    }

    return moved;
  }

  static async searchFiles(userId, searchQuery) {
    return await File.find({
      owner: userId,
      isDeleted: false,
      $text: { $search: searchQuery },
    }).sort({ score: { $meta: "textScore" } });
  }

  static async getDeletedItems(userId) {
    const query = {
      owner: userId,
      isDeleted: true,
    };

    const [files, folders] = await Promise.all([
      File.find(query)
        .populate({ path: "folder", select: "name isDeleted" })
        .lean(),
      Folder.find(query).lean(),
    ]);

    const fileType = (ext) => {
      const e = (ext || "").toLowerCase();

      if (
        ["jpg", "jpeg", "png", "gif", "webp", "svg", "bmp"].includes(e)
      ) {
        return "photo";
      }

      if (
        ["mp4", "mov", "avi", "mkv", "webm"].includes(e)
      ) {
        return "video";
      }

      return "file";
    };

    const standaloneFiles = files.filter(
      (f) => !f.folder?.isDeleted
    );

    const mappedFiles = standaloneFiles.map((f) => ({
      id: f._id.toString(),
      itemType: "file",
      name: f.name,
      type: fileType(f.extension),
      folder: f.folder?.name || "Root",
      category: f.extension ? f.extension.toUpperCase() : "File",
      deletedAt: f.deletedAt,
    }));

    const deletedFolderIds = new Set(
      folders.map((folder) => folder._id.toString())
    );

    const topLevelDeletedFolders = folders.filter(
      (folder) =>
        !folder.parentFolder ||
        !deletedFolderIds.has(folder.parentFolder.toString())
    );

    const mappedFolders = topLevelDeletedFolders.map((f) => ({
      id: f._id.toString(),
      itemType: "folder",
      name: f.name,
      type: "folder",
      folder: "Folder",
      category: "Folder",
      deletedAt: f.deletedAt,
    }));

    return [...mappedFiles, ...mappedFolders].sort(
      (a, b) => new Date(b.deletedAt) - new Date(a.deletedAt)
    );
  }

  static async restoreFolder(folderId, userId) {
    return FolderService.restoreFolder(folderId, userId);
  }

  static async permanentDeleteFolder(folderId, userId) {
    return FolderService.permanentDeleteFolder(folderId, userId);
  }

  static getFileExtension(filename) {
    return path.extname(filename).toLowerCase().substring(1);
  }

  static generateFilePath(userId, folderId, filename) {
    const timestamp = Date.now();
    const randomStr = Math.random().toString(36).substring(7);
    const extension = this.getFileExtension(filename);
    const safeFilename = `${timestamp}-${randomStr}.${extension}`;

    const pathParts = [
      process.cwd(),
      "public",
      "uploads",
      userId.toString(),
    ];

    if (folderId) {
      pathParts.push(folderId.toString());
    }

    pathParts.push(safeFilename);

    return path.join(...pathParts);
  }

  static generateFileUrl(userId, folderId, filename) {
    const urlParts = ["/uploads", userId.toString()];

    if (folderId) {
      urlParts.push(folderId.toString());
    }

    urlParts.push(filename);

    return urlParts.join("/");
  }

  static async ensureUploadDirectory(userId, folderId = null) {
    const pathParts = [
      process.cwd(),
      "public",
      "uploads",
      userId.toString(),
    ];

    if (folderId) {
      pathParts.push(folderId.toString());
    }

    const uploadDir = path.join(...pathParts);

    try {
      await fs.access(uploadDir);
    } catch {
      await fs.mkdir(uploadDir, { recursive: true });
    }

    return uploadDir;
  }
}
