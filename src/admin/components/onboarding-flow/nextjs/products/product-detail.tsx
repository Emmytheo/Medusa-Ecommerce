import { useAdminProduct } from "medusa-react";
import { StepContentProps } from "../../../../widgets/onboarding-flow/onboarding-flow";
import { Button, Text } from "@medusajs/ui";

const ProductDetailNextjs = ({ onNext, isComplete, data }: StepContentProps) => {
  const { product, isLoading: productIsLoading } = useAdminProduct(data?.product_id);
  return (
    <div>
      <div className="flex flex-col gap-2">
        <Text>
          Sample products have been created in your Afriomarkets store. You can
          scroll down to review and edit product details.
        </Text>
        <Text>
          Click the button below to preview this listing on the Afriomarkets
          Storefront.
        </Text>
      </div>
      <div className="flex gap-2 mt-6">
        <a
          href={`https://www.afriomarkets.com/products/${product?.handle}`}
          target="_blank"
          rel="noreferrer"
        >
          <Button variant="primary" size="base" isLoading={productIsLoading}>
            Open Afriomarkets Storefront
          </Button>
        </a>
        {!isComplete && (
          <Button variant="secondary" size="base" onClick={() => onNext()}>
            Next step
          </Button>
        )}
      </div>
    </div>
  );
};

export default ProductDetailNextjs;
