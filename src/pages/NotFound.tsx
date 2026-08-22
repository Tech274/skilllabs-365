import { useLocation, Link } from "react-router-dom";
import { useEffect } from "react";
import { BrandMark } from "@/components/BrandMark";
import { BRAND } from "@/lib/brand";
import { Button } from "@/components/ui/button";

const NotFound = () => {
  const location = useLocation();

  useEffect(() => {
    console.error("404 Error: User attempted to access non-existent route:", location.pathname);
  }, [location.pathname]);

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-6 bg-background p-4">
      <BrandMark size="md" showTagline />
      <div className="text-center space-y-2">
        <h1 className="text-4xl font-bold text-foreground">404</h1>
        <p className="text-muted-foreground">
          That page is not part of {BRAND.name}. It may have moved or the link expired.
        </p>
      </div>
      <Button asChild>
        <Link to="/">Return to {BRAND.name}</Link>
      </Button>
    </main>
  );
};

export default NotFound;
