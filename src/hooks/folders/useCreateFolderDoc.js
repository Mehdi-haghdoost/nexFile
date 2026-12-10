"use client";

import { useCallback, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { api } from "@/lib/fetchWithAuth";
import { showErrorToast } from "@/lib/toast";

// Creates a paper doc inside a folder, including one shared with the caller, and opens it
export const useCreateFolderDoc = () => {
  const router = useRouter();
  const [isCreating, setIsCreating] = useState(false);

  // Guards against a double click creating two docs before the state updates
  const inFlight = useRef(false);

  const createDoc = useCallback(async (folderId) => {
    if (inFlight.current) return null;

    inFlight.current = true;
    setIsCreating(true);

    try {
      const response = await api.post("/api/files/paper", { name: "Untitled Document", folderId });
      const data = await response.json().catch(() => null);

      if (!response.ok || !data?.success || !data.file?.id) {
        throw new Error(data?.message || "Failed to create the doc");
      }

      router.push(`/paper-doc/${data.file.id}`);
      return data.file;
    } catch (error) {
      // A dead session already redirects to login inside fetchWithAuth
      if (error.message !== "Session expired") {
        showErrorToast(error.message || "Failed to create the doc");
      }
      return null;
    } finally {
      inFlight.current = false;
      setIsCreating(false);
    }
  }, [router]);

  return { createDoc, isCreating };
};