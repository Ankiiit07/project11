import React, { useState, useEffect, useMemo } from "react";
import { Link, useNavigate } from "react-router-dom";
import { SameDayNotice, isBengaluruPincode } from "../components/SameDayBengaluru";
import {
  ArrowLeft,
  Lock,
  MapPin,
  User,
  CheckCircle,
  ShoppingBag,
  Truck,
  Package,
  Zap,
  Clock,
  Calendar,
} from "../components/icons";
import { useCart } from "../context/CartContextOptimized";
import { useUser } from "../context/UserContext";
import { useNotification } from "../components/NotificationSystem";
import { StepProgress, ProgressBar, LoadingOverlay } from "../components/LoadingSystem";
import PaymentButton from "../components/PaymentButton";
import { useRazorpayCheckout } from "../hooks/useRazorpay";
import { getProductById } from "../data/products";
import { DISCOUNT_CODES, normalizeDiscountCode, priceCart } from "../utils/pricing";
import {
  calculateShipping,
  formatWeight,
  DEFAULT_SHIPPING_RATES,
  getShippingOptions,
  getDeliveryEstimate,
  isValidPincode,
  getDeliveryZone,
  ShippingMethod,
} from "../utils/shippingCalculator";

const CheckoutPage: React.FC = () => {
  // Scroll to top when component mounts
  React.useEffect(() => {
    window.scrollTo({ top: 0, behavior: "smooth" });
  }, []);

  const { state: cartState, dispatch: cartDispatch } = useCart();
  const { user, updateProfile } = useUser();
  const navigate = useNavigate();
  const notification = useNotification();
  const { pay, step: paymentStep, error: paymentError, clearError } = useRazorpayCheckout();

  const [formData, setFormData] = useState({
    email: user?.email || "",
    firstName: "",
    lastName: "",
    phone: "",
    address: "",
    city: "",
    state: "",
    zipCode: "",
    country: "IN",
  });

  const [isFormValid, setIsFormValid] = useState(false);
  const [currentStep, setCurrentStep] = useState(0);
  const [selectedShippingMethod, setSelectedShippingMethod] = useState<ShippingMethod>('standard');
  const [deliveryEstimate, setDeliveryEstimate] = useState<string>('');
  
  // Discount code state
  const [discountCode, setDiscountCode] = useState('');
  const [appliedDiscount, setAppliedDiscount] = useState<{code: string, percentage: number} | null>(null);
  const [discountError, setDiscountError] = useState('');

  // Calculate base shipping based on weight
  const shippingResult = useMemo(() => calculateShipping(
    cartState.items.map(item => ({
      weight: getProductById(item.id)?.weight ?? item.weight ?? 100,
      quantity: item.quantity,
      price: item.price,
    })),
    cartState.total
  ), [cartState.items, cartState.total]);

  // Get available shipping options based on pincode
  const shippingOptions = useMemo(() => {
    if (formData.zipCode && isValidPincode(formData.zipCode)) {
      return getShippingOptions(formData.zipCode, cartState.total, shippingResult.shippingCharge);
    }
    return [];
  }, [formData.zipCode, cartState.total, shippingResult.shippingCharge]);

  // Get current selected shipping option
  const selectedShippingOption = useMemo(() => {
    return shippingOptions.find(opt => opt.id === selectedShippingMethod) || shippingOptions[0];
  }, [shippingOptions, selectedShippingMethod]);

  // Update delivery estimate when pincode or shipping method changes
  useEffect(() => {
    if (formData.zipCode && isValidPincode(formData.zipCode)) {
      setDeliveryEstimate(getDeliveryEstimate(formData.zipCode, selectedShippingMethod));
      
      // Check if express is available for this pincode
      const zone = getDeliveryZone(formData.zipCode);
      if (!zone.expressAvailable && selectedShippingMethod === 'express') {
        setSelectedShippingMethod('standard');
      }
    } else {
      setDeliveryEstimate('');
    }
  }, [formData.zipCode, selectedShippingMethod]);

  const REQUIRED_FIELDS = ["email", "firstName", "lastName", "phone", "address", "city", "state", "zipCode"] as const;
  const isComplete = (data: typeof formData) =>
    REQUIRED_FIELDS.every((field) => data[field].trim() !== "");

  const handleInputChange = (
    e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>
  ) => {
    const newFormData = {
      ...formData,
      [e.target.name]: e.target.value,
    };
    setFormData(newFormData);
    setIsFormValid(isComplete(newFormData));
  };

  // Signed-in customers: fill any empty fields from their saved account details.
  useEffect(() => {
    if (!user) return;
    const [firstName = "", ...rest] = (user.name || "").trim().split(/\s+/);
    const saved = {
      email: user.email || "",
      firstName,
      lastName: rest.join(" "),
      phone: user.phone || "",
      address: user.address?.street || "",
      city: user.address?.city || "",
      state: user.address?.state || "",
      zipCode: user.address?.zipCode || "",
    };
    setFormData((current) => {
      const next = { ...current };
      (Object.keys(saved) as (keyof typeof saved)[]).forEach((key) => {
        if (!next[key].trim() && saved[key]) next[key] = saved[key];
      });
      setIsFormValid(isComplete(next));
      return next;
    });
  }, [user]);

  // The same pricing the server charges. Before a valid PIN code is entered, price
  // standard delivery for the rest of India.
  const quoteResult = useMemo(() => {
    try {
      const quote = priceCart(
        cartState.items.map((i) => ({ id: i.id, quantity: i.quantity, type: i.type })),
        {
          discountCode: appliedDiscount?.code,
          shippingMethod: selectedShippingMethod,
          pincode: isValidPincode(formData.zipCode) ? formData.zipCode : "999999",
        }
      );
      return { quote, error: "" };
    } catch (err) {
      return { quote: null, error: err instanceof Error ? err.message : "Could not price your cart" };
    }
  }, [cartState.items, appliedDiscount, selectedShippingMethod, formData.zipCode]);
  const quote = quoteResult.quote;

  const handlePay = async () => {
    clearError();
    setCurrentStep(2);
    const order = await pay({
      items: cartState.items.map((i) => ({ id: i.id, quantity: i.quantity, type: i.type })),
      discountCode: appliedDiscount?.code,
      shippingMethod: selectedShippingMethod,
      customer: {
        email: formData.email.trim(),
        firstName: formData.firstName.trim(),
        lastName: formData.lastName.trim(),
        phone: formData.phone.trim(),
        address: formData.address.trim(),
        city: formData.city.trim(),
        state: formData.state.trim(),
        zipCode: formData.zipCode.trim(),
      },
    });
    if (!order) {
      setCurrentStep(1);
      return;
    }

    setCurrentStep(3);
    // Save these details to the customer's account for next time (no-op for guests).
    updateProfile({
      name: user?.name || `${formData.firstName} ${formData.lastName}`.trim(),
      phone: formData.phone,
      address: {
        street: formData.address,
        city: formData.city,
        state: formData.state,
        zipCode: formData.zipCode,
        country: "IN",
      },
    }).catch((err) => console.warn("Could not save profile:", err));

    cartDispatch({ type: "CLEAR_CART" });
    navigate(`/thank-you?orderId=${order.id}`, { state: { orderDetails: order } });
  };

  // Apply discount code
  const applyDiscount = () => {
    const code = discountCode.trim().toUpperCase();
    if (!code) {
      setDiscountError('Please enter a discount code');
      return;
    }

    if (normalizeDiscountCode(code)) {
      const percentage = DISCOUNT_CODES[code];
      setAppliedDiscount({ code, percentage });
      setDiscountError('');
      notification.success(`Discount code "${code}" applied! ${percentage}% off`);
    } else {
      setDiscountError('Invalid discount code');
      setAppliedDiscount(null);
    }
  };

  // Remove discount code
  const removeDiscount = () => {
    setAppliedDiscount(null);
    setDiscountCode('');
    setDiscountError('');
  };

  const discountAmount = quote?.discount ?? 0;
  const shipping = quote?.shipping ?? shippingResult.shippingCharge;
  const finalTotal = quote?.total ?? 0;

  if (cartState.items.length === 0) {
    return (
      <div className="min-h-screen bg-cream page-container py-8">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="text-center py-16">
            <ShoppingBag className="h-16 w-16 text-gray-400 mx-auto mb-6" />
            <h1 className="text-2xl font-bold text-gray-900 mb-4">
              No items to checkout
            </h1>
            <p className="text-gray-600 mb-8">
              Add some products to your cart first.
            </p>
            <Link
              to="/products"
              className="inline-flex items-center px-6 py-3 bg-primary hover:bg-primary-dark text-white font-medium rounded-lg"
            >
              Shop Products
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <LoadingOverlay loading={paymentStep === "confirming"} message="Confirming your payment...">
      <div className="min-h-screen bg-cream py-8">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          {/* Header */}
          <div className="mb-8">
            <Link
              to="/cart"
              className="inline-flex items-center text-primary hover:text-primary-dark mb-4 bg-white px-4 py-2 rounded-lg shadow-sm z-10 relative"
            >
              <ArrowLeft className="h-4 w-4 mr-2" />
              Back to Cart
            </Link>
            <h1 className="text-3xl font-bold text-gray-900">
              Secure Checkout
            </h1>
            <p className="text-gray-600 mt-2">
              Complete your order with our secure payment system
            </p>
            <SameDayNotice pincode={formData.zipCode} className="mt-4" />
          </div>

          {/* Progress Indicator */}
          <div className="mb-8 bg-white rounded-lg shadow-sm p-6">
            <StepProgress
              steps={["Cart Review", "Customer Info", "Payment", "Complete"]}
              currentStep={currentStep}
              className="mb-4"
            />
            <ProgressBar
              progress={(currentStep + 1) * 25}
              showPercentage={false}
            />
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-12">
            {/* Checkout Form */}
            <div className="space-y-8">
              {/* Contact Information */}
              <div className="bg-white rounded-xl shadow-sm p-6">
                <div className="flex items-center mb-6">
                  <User className="h-6 w-6 text-primary mr-3" />
                  <h2 className="text-xl font-semibold text-gray-900">
                    Contact Information
                  </h2>
                </div>

                <div className="space-y-4">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">
                      Email Address *
                    </label>
                    <input
                      type="email"
                      name="email"
                      value={formData.email}
                      onChange={handleInputChange}
                      required
                      className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary focus:border-transparent"
                      placeholder="your.email@example.com"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-2">
                        First Name *
                      </label>
                      <input
                        type="text"
                        name="firstName"
                        value={formData.firstName}
                        onChange={handleInputChange}
                        required
                        className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary focus:border-transparent"
                        placeholder="John"
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-2">
                        Last Name *
                      </label>
                      <input
                        type="text"
                        name="lastName"
                        value={formData.lastName}
                        onChange={handleInputChange}
                        required
                        className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary focus:border-transparent"
                        placeholder="Doe"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">
                      Phone Number *
                    </label>
                    <input
                      type="tel"
                      name="phone"
                      value={formData.phone}
                      onChange={handleInputChange}
                      required
                      placeholder="+91 98765 43210"
                      className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary focus:border-transparent"
                    />
                  </div>
                </div>
              </div>

              {/* Shipping Address */}
              <div className="bg-white rounded-xl shadow-sm p-6">
                <div className="flex items-center mb-6">
                  <MapPin className="h-6 w-6 text-primary mr-3" />
                  <h2 className="text-xl font-semibold text-gray-900">
                    Shipping Address
                  </h2>
                </div>

                <div className="space-y-4">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">
                      Street Address *
                    </label>
                    <input
                      type="text"
                      name="address"
                      value={formData.address}
                      onChange={handleInputChange}
                      required
                      className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary focus:border-transparent"
                      placeholder="123 Main Street, Apartment 4B"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-2">
                        City *
                      </label>
                      <input
                        type="text"
                        name="city"
                        value={formData.city}
                        onChange={handleInputChange}
                        required
                        className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary focus:border-transparent"
                        placeholder="Mumbai"
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-2">
                        State *
                      </label>
                      <input
                        type="text"
                        name="state"
                        value={formData.state}
                        onChange={handleInputChange}
                        required
                        className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary focus:border-transparent"
                        placeholder="Maharashtra"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-2">
                        PIN Code *
                      </label>
                      <input
                        type="text"
                        name="zipCode"
                        value={formData.zipCode}
                        onChange={handleInputChange}
                        required
                        maxLength={6}
                        className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary focus:border-transparent"
                        placeholder="400001"
                      />
                      {isBengaluruPincode(formData.zipCode) && (
                        <p className="text-sm text-green-600 mt-1 flex items-center">
                          <Truck className="h-3 w-3 mr-1" />
                          Same-day delivery in Bengaluru
                        </p>
                      )}
                      {formData.zipCode && isValidPincode(formData.zipCode) && deliveryEstimate && !isBengaluruPincode(formData.zipCode) && (
                        <p className="text-sm text-green-600 mt-1 flex items-center">
                          <Calendar className="h-3 w-3 mr-1" />
                          {deliveryEstimate}
                        </p>
                      )}
                      {formData.zipCode && formData.zipCode.length === 6 && !isValidPincode(formData.zipCode) && (
                        <p className="text-sm text-red-500 mt-1">Invalid PIN code</p>
                      )}
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-2">
                        Country
                      </label>
                      <input
                        type="text"
                        value="India"
                        readOnly
                        aria-label="Country"
                        className="w-full px-4 py-3 border border-gray-200 rounded-lg bg-gray-50 text-gray-600"
                      />
                    </div>
                  </div>
                </div>
              </div>

              {/* Delivery Options */}
              {shippingOptions.length > 0 && (
                <div className="bg-white rounded-xl shadow-sm p-6">
                  <div className="flex items-center mb-6">
                    <Truck className="h-6 w-6 text-primary mr-3" />
                    <h2 className="text-xl font-semibold text-gray-900">
                      Delivery Options
                    </h2>
                  </div>

                  <div className="space-y-3">
                    {shippingOptions.map((option) => (
                      <label
                        key={option.id}
                        className={`flex items-center p-4 border-2 rounded-lg cursor-pointer ${
 selectedShippingMethod === option.id
 ? 'border-primary bg-primary/5'
 : 'border-gray-200 hover:border-gray-300'
 } ${!option.available ? 'opacity-50 cursor-not-allowed' : ''}`}
                      >
                        <input
                          type="radio"
                          name="shippingMethod"
                          value={option.id}
                          checked={selectedShippingMethod === option.id}
                          onChange={() => option.available && setSelectedShippingMethod(option.id)}
                          disabled={!option.available}
                          className="h-4 w-4 text-primary focus:ring-primary"
                        />
                        <div className="ml-3 flex-1">
                          <div className="flex items-center justify-between">
                            <span className="font-medium text-gray-900 flex items-center">
                              {option.id === 'express' && (
                                <Zap className="h-4 w-4 text-yellow-500 mr-1" />
                              )}
                              {option.name}
                            </span>
                            <span className={`font-semibold ${option.charge === 0 ? 'text-green-600' : 'text-gray-900'}`}>
                              {option.charge === 0 ? 'FREE' : `₹${option.charge}`}
                            </span>
                          </div>
                          <p className="text-sm text-gray-600 flex items-center mt-1">
                            <Clock className="h-3 w-3 mr-1" />
                            {option.description}
                          </p>
                        </div>
                      </label>
                    ))}
                  </div>

                  {/* Express delivery info for Mumbai */}
                  {shippingOptions.some(opt => opt.id === 'express' && opt.available) && (
                    <div className="mt-4 p-3 bg-yellow-50 border border-yellow-200 rounded-lg">
                      <p className="text-sm text-yellow-800 flex items-center">
                        <Zap className="h-4 w-4 mr-2 text-yellow-600" />
                        <span><strong>Express Delivery</strong> available for Mumbai addresses only - Get your order by tomorrow!</span>
                      </p>
                    </div>
                  )}
                </div>
              )}

              {/* Payment Security Notice */}
              <div className="bg-amber-50 border border-amber-200 rounded-xl p-6">
                <div className="flex items-start">
                  <Lock className="h-6 w-6 text-amber-600 mr-3 mt-1" />
                  <div>
                    <h3 className="font-semibold text-amber-900 mb-2">
                      Secure Payment Guarantee
                    </h3>
                    <p className="text-sm text-amber-700 leading-relaxed">
                      Your payment information is encrypted and secure. We use
                      Razorpay&apos;s industry-leading security measures to protect
                      your data. We never store your card details.
                    </p>
                  </div>
                </div>
              </div>
            </div>

            {/* Order Summary */}
            <div className="space-y-6">
              <div className="bg-white rounded-xl shadow-sm p-6 sticky top-4">
                <h2 className="text-xl font-semibold text-gray-900 mb-6">
                  Order Summary
                </h2>

                {/* Order Items */}
                <div className="space-y-4 mb-6">
                  {cartState.items.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-center space-x-4 p-3 bg-gray-50 rounded-lg"
                    >
                      <img
                        src={item.image}
                        alt={item.name}
                        className="w-12 h-12 object-contain rounded-lg bg-cream p-1"
                      />
                      <div className="flex-1">
                        <h4 className="font-medium text-gray-900 text-sm">
                          {item.name}
                        </h4>
                        <p className="text-sm text-gray-600">
                          Qty: {item.quantity}
                        </p>
                        {item.type === "subscription" && (
                          <p className="text-xs text-primary font-medium">Subscription</p>
                        )}
                      </div>
                      <span className="font-semibold text-gray-900">
                        ₹{(item.price * item.quantity).toFixed(2)}
                      </span>
                    </div>
                  ))}
                </div>

                {/* Totals */}
                <div className="space-y-3 border-t pt-4">
                  <div className="flex justify-between text-sm">
                    <span className="text-gray-600">
                      Subtotal ({cartState.itemCount} items)
                    </span>
                    <span>
                      ₹{(quote?.subtotal ?? cartState.total).toFixed(2)}
                    </span>
                  </div>

<div className="flex justify-between text-sm">
                    <span className="text-gray-600 flex items-center">
                      {selectedShippingMethod === 'express' ? (
                        <Zap className="h-4 w-4 mr-1 text-yellow-500" />
                      ) : (
                        <Truck className="h-4 w-4 mr-1" />
                      )}
                      {selectedShippingOption?.name || 'Shipping'} ({formatWeight(shippingResult.totalWeight)})
                    </span>
                    <span
                      className={
                        shipping === 0 ? "text-green-600 font-medium" : ""
                      }
                    >
                      {shipping === 0 ? "Free" : `₹${shipping.toFixed(2)}`}
                    </span>
                  </div>

                  {/* Delivery estimate */}
                  {deliveryEstimate && (
                    <div className="flex justify-between text-sm">
                      <span className="text-gray-600 flex items-center">
                        <Calendar className="h-4 w-4 mr-1" />
                        Estimated Delivery
                      </span>
                      <span className="text-green-600 font-medium">
                        {deliveryEstimate.replace('Delivery by ', '').replace('Delivery between ', '')}
                      </span>
                    </div>
                  )}

                  {/* Discount Code Section */}
                  <div className="pt-4 pb-4 border-t border-b">
                    {!appliedDiscount ? (
                      <div className="space-y-3">
                        <label className="block text-sm font-medium text-gray-700">
                          Have a discount code?
                        </label>
                        <div className="flex gap-2">
                          <input
                            type="text"
                            value={discountCode}
                            onChange={(e) => {
                              setDiscountCode(e.target.value.toUpperCase());
                              setDiscountError('');
                            }}
                            placeholder="Enter code"
                            className="flex-1 px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-primary focus:border-transparent"
                            data-testid="discount-code-input"
                          />
                          <button
                            onClick={applyDiscount}
                            className="px-6 py-2 bg-primary hover:bg-primary-dark text-white font-medium rounded-lg"
                            data-testid="apply-discount-button"
                          >
                            Apply
                          </button>
                        </div>
                        {discountError && (
                          <p className="text-sm text-red-600">{discountError}</p>
                        )}
                                              </div>
                    ) : (
                      <div className="flex justify-between items-center">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium text-green-600">
                            Code "{appliedDiscount.code}" applied!
                          </span>
                        </div>
                        <button
                          onClick={removeDiscount}
                          className="text-sm text-red-600 hover:text-red-700 font-medium"
                          data-testid="remove-discount-button"
                        >
                          Remove
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Discount Amount */}
                  {appliedDiscount && (
                    <div className="flex justify-between text-sm text-green-600 font-medium">
                      <span>Discount ({appliedDiscount.percentage}% off)</span>
                      <span>-₹{discountAmount.toFixed(2)}</span>
                    </div>
                  )}

                  <div className="flex justify-between text-lg font-bold border-t pt-3">
                    <span>Total</span>
                    <span>₹{(finalTotal || 0).toFixed(2)}</span>
                  </div>
                </div>

                

                {/* Payment Button */}
                <div className="mt-6">
                  <PaymentButton
                    amount={finalTotal}
                    step={paymentStep}
                    disabled={!isFormValid || !quote || !isValidPincode(formData.zipCode)}
                    onClick={handlePay}
                  />
                </div>

                {quoteResult.error ? (
                  <p className="text-sm text-red-600 text-center mt-3" role="alert">{quoteResult.error}</p>
                ) : !isFormValid ? (
                  <p className="text-sm text-gray-500 text-center mt-3">
                    Please fill in all required fields to proceed with payment
                  </p>
                ) : null}
                {paymentError && (
                  <p className="text-sm text-red-600 text-center mt-3" role="alert">{paymentError}</p>
                )}

                {/* Shipping Details */}
                {!shippingResult.isFreeShipping && (
                  <div className="mt-4 p-4 bg-blue-50 border border-blue-200 rounded-lg">
                    <div className="flex items-center mb-2">
                      <Package className="h-5 w-5 text-blue-600 mr-2" />
                      <span className="font-medium text-blue-900">Shipping Details</span>
                    </div>
                    <div className="text-sm text-blue-800 space-y-1">
                      <p>Total Weight: {formatWeight(shippingResult.totalWeight)}</p>
                      <p>Items: {shippingResult.itemCount}</p>
                      {shippingResult.breakdown.baseCharge > 0 && (
                        <p>Base Charge: ₹{shippingResult.breakdown.baseCharge}</p>
                      )}
                      {shippingResult.breakdown.weightCharge > 0 && (
                        <p>Weight Charge: ₹{shippingResult.breakdown.weightCharge}</p>
                      )}
                      {shippingResult.breakdown.itemCharge > 0 && (
                        <p>Item Charge: ₹{shippingResult.breakdown.itemCharge}</p>
                      )}
                    </div>
                  </div>
                )}

                {/* Free Shipping Notice */}
                {cartState.total < DEFAULT_SHIPPING_RATES.freeShippingThreshold && (
                  <div className="mt-4 p-3 bg-yellow-50 border border-yellow-200 rounded-lg">
                    <p className="text-sm text-yellow-800">
                      Add ₹{(DEFAULT_SHIPPING_RATES.freeShippingThreshold - cartState.total).toFixed(2)} more for free
                      shipping!
                    </p>
                  </div>
                )}

                {/* Free Shipping Badge */}
                {shippingResult.isFreeShipping && (
                  <div className="mt-4 p-3 bg-green-50 border border-green-200 rounded-lg">
                    <div className="flex items-center">
                      <CheckCircle className="h-5 w-5 text-green-600 mr-2" />
                      <span className="text-green-800 font-medium">
                        You qualify for FREE shipping!
                      </span>
                    </div>
                    <p className="text-sm text-green-700 mt-1">
                      You&apos;re saving ₹{shippingResult.breakdown.discount} on shipping
                    </p>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </LoadingOverlay>
  );
};

export default CheckoutPage;
