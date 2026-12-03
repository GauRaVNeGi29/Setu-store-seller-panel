-- Vendors: a third status, "Needs approval". Existing vendors keep their status.
ALTER TYPE "VendorStatus" ADD VALUE 'pending';
